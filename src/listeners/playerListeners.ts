import {
  type AudioPlayer,
  type AudioPlayerState,
  AudioPlayerStatus,
  entersState,
  type VoiceConnection,
  type VoiceConnectionState,
  VoiceConnectionStatus,
} from '@discordjs/voice';
import { captureError } from 'src/config/monitoring';
import { sendEmbed } from 'src/core/messages';
import { remove, skipSong } from 'src/core/player';
import { withGuildSettings } from 'src/core/settings';
import { trackPlay } from 'src/core/stats';
import { shiftSongs } from 'src/database/queries/guilds/update';

export const createAudioPlayerListener = (audioPlayer: AudioPlayer, guildId: string) => {
  // @discordjs/voice emits from its global audio loop: re-enter this guild's context (language, prefix)
  audioPlayer.on('stateChange', (oldState, newState) =>
    withGuildSettings(guildId, () => handleStateChange(guildId, oldState, newState)).catch((e) => {
      console.error('[player] stateChange error:', e);
      captureError(e, { guildId, step: 'stateChange' });
    })
  );

  audioPlayer.on('error', (error: unknown) => {
    console.error('[player] audio player error:', error);
    captureError(error, { guildId, step: 'audioPlayer' });
    remove(guildId).catch((e) => {
      console.error('[player] remove error:', e);
      captureError(e, { guildId, step: 'remove' });
    });
  });
};

const handleStateChange = async (guildId: string, oldState: AudioPlayerState, newState: AudioPlayerState) => {
  // The resource changes when a song ends (→ Idle) and when it's skipped (play() of the next one: → Buffering)
  const oldResource = 'resource' in oldState ? oldState.resource : undefined;
  const newResource = 'resource' in newState ? newState.resource : undefined;
  if (oldResource && oldResource !== newResource) trackPlay(guildId, oldResource);

  // Playing → Idle: track finished. Buffering → Idle: the stream ended before
  // playback started (e.g. yt-dlp failed) — move on instead of stalling the queue.
  if (
    newState.status === AudioPlayerStatus.Idle &&
    (oldState.status === AudioPlayerStatus.Playing || oldState.status === AudioPlayerStatus.Buffering)
  ) {
    try {
      await skipSong(guildId);
    } catch (e) {
      console.error('[player] skipSong error:', e);
      captureError(e, { guildId, step: 'skipSong' });
    }
    return;
  } else if (newState.status === AudioPlayerStatus.Playing && oldState.status === AudioPlayerStatus.Buffering) {
    try {
      await sendEmbed(guildId);
    } catch (e) {
      console.error('[player] sendEmbed error:', e);
      captureError(e, { guildId, step: 'sendEmbed' });
    }
    return;
  }
};

export const removeAllAudioPlayerListener = (audioPlayer: AudioPlayer) => {
  audioPlayer.removeAllListeners();
};

type VoiceConnectionHandlers = {
  error: (error: Error) => void;
  stateChange: (oldState: VoiceConnectionState, newState: VoiceConnectionState) => void;
};

// joinVoiceChannel() returns the guild's existing connection: songPlayer runs once per song,
// so the listeners are only attached the first time a connection is seen
const voiceConnectionHandlers = new WeakMap<VoiceConnection, VoiceConnectionHandlers>();

// Time a disconnected connection gets to start reconnecting on its own (moved to another channel)
export const RECONNECT_TIMEOUT_MS = 5_000;

export const attachVoiceConnectionListeners = (connection: VoiceConnection, guildId: string) => {
  if (voiceConnectionHandlers.has(connection)) return;

  const stop = (step: string) =>
    remove(guildId).catch((e) => {
      console.error(`[player] remove error (${step}):`, e);
      captureError(e, { guildId, step });
    });

  const handlers: VoiceConnectionHandlers = {
    error: (error) => {
      console.error(`[player] voice connection error for guild ${guildId}:`, error);
      captureError(error, { guildId, step: 'voiceConnection' });
      void stop('voiceConnection');
    },
    stateChange: (_, newState) => {
      if (newState.status !== VoiceConnectionStatus.Disconnected) return;
      void handleDisconnect(connection, guildId, stop);
    },
  };

  voiceConnectionHandlers.set(connection, handlers);
  connection.on('error', handlers.error);
  connection.on('stateChange', handlers.stateChange);
};

/** Removes the listeners added by attachVoiceConnectionListeners, before the bot destroys the connection itself. */
export const detachVoiceConnectionListeners = (connection: VoiceConnection) => {
  const handlers = voiceConnectionHandlers.get(connection);
  if (!handlers) return;
  connection.off('error', handlers.error);
  connection.off('stateChange', handlers.stateChange);
  voiceConnectionHandlers.delete(connection);
};

// Same approach as the discord.js guide: a connection that starts signalling / connecting again
// shortly after Disconnected was moved to another channel (or is resuming), anything else is a real
// disconnect (kicked, channel deleted, lost access)
const handleDisconnect = async (
  connection: VoiceConnection,
  guildId: string,
  stop: (step: string) => Promise<void>
) => {
  try {
    await Promise.race([
      entersState(connection, VoiceConnectionStatus.Signalling, RECONNECT_TIMEOUT_MS),
      entersState(connection, VoiceConnectionStatus.Connecting, RECONNECT_TIMEOUT_MS),
    ]);
    return;
  } catch {
    // Not reconnecting
  }
  // Stopped meanwhile (remove() detaches the listeners and destroys the connection): a new
  // connection may already be playing the next request, leave it alone
  if (!voiceConnectionHandlers.has(connection)) return;
  if (connection.state.status === VoiceConnectionStatus.Destroyed) return;

  console.log(`Voice connection has been destroyed for guild ${guildId}`);
  try {
    await shiftSongs(guildId);
  } catch (e) {
    console.error('[player] shiftSongs error (disconnect):', e);
    captureError(e, { guildId, step: 'disconnect' });
  }
  await stop('disconnect');
};
