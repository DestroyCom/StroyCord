import type { ChildProcess } from 'node:child_process';
import {
  AudioPlayerStatus,
  createAudioPlayer,
  createAudioResource,
  demuxProbe,
  getVoiceConnection,
  joinVoiceChannel,
  StreamType,
  VoiceConnectionStatus,
} from '@discordjs/voice';
import { activePlayers, client } from 'src/Bot';
import { captureError, captureMessage } from 'src/config/monitoring';
import { sendErrorEmbed } from 'src/core/messages';
import { trackPlay } from 'src/core/stats';
import { createYtdlpStream, extractYtdlpError } from 'src/core/ytdlp';
import { emptyNextSongs, removeCurrentPlayingSong } from 'src/database/queries/guilds/delete';
import { getCurrentVoiceChannel, getFirstSong, getNextSongs } from 'src/database/queries/guilds/get';
import { shiftSongs } from 'src/database/queries/guilds/update';
import {
  attachVoiceConnectionListeners,
  createAudioPlayerListener,
  detachVoiceConnectionListeners,
  removeAllAudioPlayerListener,
} from 'src/listeners/playerListeners';
import type { songInterface } from 'src/utils/interfaces';

// Current yt-dlp process per guild, killed on skip/stop so it doesn't linger in the background
const ytdlpProcesses = new Map<string, ChildProcess>();

// Current playback attempt per guild: a new song or a stop replaces it. Checked after every await
// of a failure path, so a late recovery can't skip a song that started meanwhile.
const playbackTokens = new Map<string, symbol>();

// Bytes read to detect a WebM/Ogg Opus header before falling back to ffmpeg
const PROBE_SIZE = 64 * 1024;

const killYtdlp = (guildId: string) => {
  const proc = ytdlpProcesses.get(guildId);
  ytdlpProcesses.delete(guildId);
  if (proc && proc.exitCode === null && !proc.killed) proc.kill();
};

export const songPlayer = async (guildId: string) => {
  const voiceChannel = await getCurrentVoiceChannel(guildId);
  const nextSong: songInterface = await getFirstSong(guildId);
  const adapterCreator = (await client.guilds.fetch(voiceChannel.guildId)).voiceAdapterCreator;
  let audioPlayer = activePlayers[guildId]?.audioPlayer;

  if (nextSong === undefined) {
    return;
  }

  const connection = joinVoiceChannel({
    channelId: voiceChannel.channelId,
    guildId: voiceChannel.guildId,
    adapterCreator,
  });
  attachVoiceConnectionListeners(connection, guildId);

  if (!audioPlayer) {
    audioPlayer = createAudioPlayer();
    activePlayers[guildId] = {
      audioPlayer,
    };

    createAudioPlayerListener(audioPlayer, guildId);
  }

  killYtdlp(guildId);
  const token = Symbol(nextSong.url);
  playbackTokens.set(guildId, token);
  const ownsPlayback = () => playbackTokens.get(guildId) === token;

  const ytdlp = createYtdlpStream(nextSong.url);
  ytdlpProcesses.set(guildId, ytdlp);
  // 'close' also follows a spawn 'error' (exitCode is set before it): only this means the process is done
  const closed = new Promise<void>((resolve) => ytdlp.once('close', () => resolve()));
  const reportFailure = (message: string) =>
    sendErrorEmbed(guildId, nextSong.requestChannel, message).catch((e) => {
      console.error('[player] error embed failed:', e);
      captureError(e, { guildId, step: 'sendErrorEmbed' });
    });

  let stderrBuf = '';
  ytdlp.stderr.on('data', (chunk: Buffer) => {
    stderrBuf += chunk.toString();
  });

  ytdlp.on('error', async (e) => {
    console.error('[player] yt-dlp spawn error:', e);
    captureError(e, { guildId, url: nextSong.url, step: 'yt-dlp spawn' });
    await sendErrorEmbed(guildId, nextSong.requestChannel, `Failed to start playback for: **${nextSong.title}**`);
  });

  ytdlp.on('close', async (code) => {
    if (ytdlpProcesses.get(guildId) === ytdlp) ytdlpProcesses.delete(guildId);
    const msg = stderrBuf.trim();
    if (msg) console.error(`[player] yt-dlp: ${msg}`);
    // code === null means the process was killed (skip / stop) — not an error
    if (code !== 0 && code !== null) {
      const reason = extractYtdlpError(msg);
      captureMessage(`yt-dlp failed: ${reason ?? `exit code ${code}`}`, {
        guildId,
        url: nextSong.url,
        title: nextSong.title,
        exitCode: code,
        stderr: msg.slice(-4000),
      });
      await sendErrorEmbed(
        guildId,
        nextSong.requestChannel,
        reason ? `**${nextSong.title}** — ${reason}` : `Could not play **${nextSong.title}** (yt-dlp exited ${code})`
      );
    }
  });

  // WebM/Opus (YouTube's usual best audio) is sent to Discord as-is; anything
  // else goes through ffmpeg + an Opus encoder (StreamType.Arbitrary).
  let probe: Awaited<ReturnType<typeof demuxProbe>>;
  // demuxProbe answers "arbitrary" for a stream that ends before any data: tell that apart
  // from a real non-Opus format (yt-dlp failed, e.g. HTTP 403, before writing anything)
  let probedBytes = 0;
  const countBytes = (chunk: Buffer) => {
    probedBytes += chunk.length;
  };
  ytdlp.stdout.on('data', countBytes);
  try {
    probe = await demuxProbe(ytdlp.stdout, PROBE_SIZE);
  } catch (e) {
    if (ytdlpProcesses.get(guildId) !== ytdlp) return; // skipped / stopped meanwhile
    console.error('[player] stream probe error:', e);
    captureError(e, { guildId, url: nextSong.url, step: 'demuxProbe' });
    killYtdlp(guildId);
    await reportFailure(`Could not play **${nextSong.title}**`);
    if (ownsPlayback()) await skipSong(guildId);
    return;
  }
  ytdlp.stdout.off('data', countBytes);
  // Skipped or stopped while probing: a newer song (or nothing) owns the player now
  if (ytdlpProcesses.get(guildId) !== ytdlp) return;

  if (probedBytes === 0 && probe.type === StreamType.Arbitrary) {
    // No audio at all: yt-dlp's 'close' handler reports its error, move on to the next song
    // without starting ffmpeg on an empty stream
    console.error(`[player] yt-dlp sent no audio for ${nextSong.url}`);
    await closed;
    // Skipped or stopped meanwhile: a newer song (or nothing) owns the player now
    if (!ownsPlayback()) return;
    if (ytdlp.exitCode === 0) await reportFailure(`Could not play **${nextSong.title}**`);
    if (ownsPlayback()) await skipSong(guildId);
    return;
  }

  console.log(`[player] streaming ${nextSong.url} via yt-dlp (${probe.type})`);
  const audioStream = createAudioResource(probe.stream, {
    inputType: probe.type,
    // Read back by the stats when the song ends
    metadata: nextSong,
  });

  audioPlayer.play(audioStream);
  connection.subscribe(audioPlayer);
};

export const skipSong = async (guildId: string) => {
  const hasFollowingSong: songInterface[] = await getNextSongs(guildId);

  if (hasFollowingSong.length === 0) {
    remove(guildId, true);
    return;
  }

  await shiftSongs(guildId);
  await songPlayer(guildId);
};

export const remove = async (guildId: string, isFromSkip: boolean = false) => {
  try {
    if (isFromSkip) {
      await removeCurrentPlayingSong(guildId);
    } else {
      await emptyNextSongs(guildId);
    }
  } finally {
    // Always release yt-dlp, the player and the voice connection, even if the DB update failed.
    // Listeners are removed before stop() so it can't trigger another skip.
    killYtdlp(guildId);
    playbackTokens.delete(guildId);

    if (activePlayers[guildId]?.audioPlayer) {
      // Listeners are removed below, so the state change can't record the song being stopped
      const { state } = activePlayers[guildId].audioPlayer;
      trackPlay(guildId, 'resource' in state ? state.resource : undefined);
      removeAllAudioPlayerListener(activePlayers[guildId].audioPlayer);
      activePlayers[guildId].audioPlayer.stop();
      delete activePlayers[guildId];
    }

    // Listeners first: destroying the connection must not trigger the disconnect handler (another remove())
    const connection = getVoiceConnection(guildId);
    if (connection) {
      detachVoiceConnectionListeners(connection);
      if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
    }
  }
};

export const pause = async (guildId: string) => {
  if (!activePlayers[guildId]) return;
  if (activePlayers[guildId].audioPlayer.state.status !== AudioPlayerStatus.Playing) return;

  activePlayers[guildId].audioPlayer.pause();
};

export const resume = async (guildId: string) => {
  if (!activePlayers[guildId]) return;
  if (activePlayers[guildId].audioPlayer.state.status !== AudioPlayerStatus.Paused) return;

  activePlayers[guildId].audioPlayer.unpause();
};
