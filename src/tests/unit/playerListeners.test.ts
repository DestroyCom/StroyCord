import { EventEmitter } from 'node:events';
import { AudioPlayerStatus } from '@discordjs/voice';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockTrackPlay, mockSkipSong, mockSendEmbed, mockRemove, mockShiftSongs } = vi.hoisted(() => ({
  mockTrackPlay: vi.fn(),
  mockSkipSong: vi.fn(),
  mockSendEmbed: vi.fn(),
  mockRemove: vi.fn().mockResolvedValue(undefined),
  mockShiftSongs: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('src/config/monitoring', () => ({ captureError: vi.fn() }));
vi.mock('src/core/messages', () => ({ sendEmbed: mockSendEmbed }));
vi.mock('src/core/player', () => ({ remove: mockRemove, skipSong: mockSkipSong }));
vi.mock('src/core/settings', () => ({ withGuildSettings: (_: string, fn: () => unknown) => Promise.resolve(fn()) }));
vi.mock('src/core/stats', () => ({ trackPlay: mockTrackPlay }));
vi.mock('src/database/queries/guilds/update', () => ({ shiftSongs: mockShiftSongs }));

import { type AudioPlayer, type VoiceConnection, VoiceConnectionStatus } from '@discordjs/voice';
import {
  attachVoiceConnectionListeners,
  createAudioPlayerListener,
  detachVoiceConnectionListeners,
  RECONNECT_TIMEOUT_MS,
} from 'src/listeners/playerListeners';

const songA = { id: 'a' };
const songB = { id: 'b' };
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('audio player listener stats', () => {
  let player: EventEmitter;

  beforeEach(() => {
    vi.clearAllMocks();
    player = new EventEmitter();
    createAudioPlayerListener(player as unknown as AudioPlayer, 'g1');
  });

  it('records the song when it ends', async () => {
    player.emit(
      'stateChange',
      { status: AudioPlayerStatus.Playing, resource: songA },
      { status: AudioPlayerStatus.Idle }
    );
    await flush();
    expect(mockTrackPlay).toHaveBeenCalledWith('g1', songA);
    expect(mockSkipSong).toHaveBeenCalledWith('g1');
  });

  it('records the song when it is skipped for the next one', async () => {
    player.emit(
      'stateChange',
      { status: AudioPlayerStatus.Playing, resource: songA },
      { status: AudioPlayerStatus.Buffering, resource: songB }
    );
    await flush();
    expect(mockTrackPlay).toHaveBeenCalledWith('g1', songA);
  });

  it('records nothing on pause or once playback starts', async () => {
    player.emit(
      'stateChange',
      { status: AudioPlayerStatus.Playing, resource: songA },
      { status: AudioPlayerStatus.Paused, resource: songA }
    );
    player.emit(
      'stateChange',
      { status: AudioPlayerStatus.Buffering, resource: songB },
      { status: AudioPlayerStatus.Playing, resource: songB }
    );
    await flush();
    expect(mockTrackPlay).not.toHaveBeenCalled();
    expect(mockSendEmbed).toHaveBeenCalledWith('g1');
  });
});

describe('voice connection listeners', () => {
  let emitter: EventEmitter & { state: { status: VoiceConnectionStatus } };
  let connection: VoiceConnection;

  const disconnect = () => {
    const oldState = emitter.state;
    emitter.state = { status: VoiceConnectionStatus.Disconnected };
    emitter.emit('stateChange', oldState, emitter.state);
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    emitter = Object.assign(new EventEmitter(), { state: { status: VoiceConnectionStatus.Ready } });
    connection = emitter as unknown as VoiceConnection;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('attaches its listeners once per connection, whatever the number of songs played', () => {
    for (let i = 0; i < 20; i++) attachVoiceConnectionListeners(connection, 'g1');
    expect(emitter.listenerCount('error')).toBe(1);
    expect(emitter.listenerCount('stateChange')).toBe(1);
  });

  it('detaches its listeners', () => {
    attachVoiceConnectionListeners(connection, 'g1');
    detachVoiceConnectionListeners(connection);
    expect(emitter.listenerCount('error')).toBe(0);
    expect(emitter.listenerCount('stateChange')).toBe(0);
  });

  it('stops playback once on a real disconnect', async () => {
    attachVoiceConnectionListeners(connection, 'g1');
    disconnect();
    await vi.advanceTimersByTimeAsync(RECONNECT_TIMEOUT_MS + 1);
    expect(mockShiftSongs).toHaveBeenCalledTimes(1);
    expect(mockRemove).toHaveBeenCalledTimes(1);
    expect(mockRemove).toHaveBeenCalledWith('g1');
  });

  it('keeps playing when the connection reconnects (moved to another channel)', async () => {
    attachVoiceConnectionListeners(connection, 'g1');
    disconnect();
    emitter.state = { status: VoiceConnectionStatus.Signalling };
    emitter.emit(VoiceConnectionStatus.Signalling);
    await vi.advanceTimersByTimeAsync(RECONNECT_TIMEOUT_MS + 1);
    expect(mockShiftSongs).not.toHaveBeenCalled();
    expect(mockRemove).not.toHaveBeenCalled();
  });

  it('does nothing when the bot stopped the connection itself meanwhile', async () => {
    attachVoiceConnectionListeners(connection, 'g1');
    disconnect();
    detachVoiceConnectionListeners(connection);
    await vi.advanceTimersByTimeAsync(RECONNECT_TIMEOUT_MS + 1);
    expect(mockRemove).not.toHaveBeenCalled();
  });
});
