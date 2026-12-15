import { ForbiddenException } from '@nestjs/common';
import { NexusVoiceService } from './nexus-voice.service';

const mockBridges: any[] = [];
jest.mock('@elevenlabs/elevenlabs-js', () => {
  class FakeSpeechEngineServer {
    options: any;
    start = jest.fn();
    stop = jest.fn(async () => undefined);
    constructor(options: any) {
      this.options = options;
      mockBridges.push(this);
    }
  }
  return {
    ElevenLabsClient: jest.fn(),
    SpeechEngine: { Server: FakeSpeechEngineServer, USER_TRANSCRIPT: 'user_transcript' },
  };
});

describe('NexusVoiceService session lifecycle', () => {
  let service: NexusVoiceService;
  const integrations: any = { getElevenLabsConfig: jest.fn() };
  const orchestrator: any = { processMessage: jest.fn() };

  beforeEach(() => {
    jest.clearAllMocks();
    service = new NexusVoiceService(integrations, orchestrator);
  });

  it('routes only the current user transcript through the existing Nexus orchestrator and streams its reply', async () => {
    const user = { id: 8, customerId: 22, role: 'EMPLOYEE', permissions: ['LEADS:VIEW'] };
    const output: string[] = [];
    const session: any = {
      isOpen: true,
      sendResponse: jest.fn(async (stream: AsyncIterable<string>) => { for await (const chunk of stream) output.push(chunk); }),
    };
    orchestrator.processMessage.mockResolvedValue({ answer: 'There are 18 pending leads.', provider: 'OpenAI' });
    (service as any).sessions.set('voice-1', { user, session, lastActive: Date.now(), controller: new AbortController() });

    await service.handleTranscript('voice-1', [
      { role: 'user', content: 'Show me today’s pending leads.' },
      { role: 'agent', content: 'Yes, I am listening.' },
    ], new AbortController().signal);

    expect(orchestrator.processMessage).toHaveBeenCalledWith(user, 'Show me today’s pending leads.', undefined, undefined, undefined);
    expect(output.join('')).toBe('There are 18 pending leads.');
  });

  it('sends the provider choice bound to the voice session with every spoken turn', async () => {
    const user = { id: 8, customerId: 22, role: 'EMPLOYEE', permissions: [] };
    const session: any = { isOpen: true, sendResponse: jest.fn(async () => undefined) };
    orchestrator.processMessage.mockResolvedValue({ answer: 'Done.', provider: 'Anthropic Claude' });
    (service as any).sessions.set('voice-4', {
      user, session, lastActive: Date.now(), controller: new AbortController(),
      policy: { primaryProvider: 'ANTHROPIC', fallbackProvider: 'GEMINI' },
    });

    await service.handleTranscript('voice-4', [{ role: 'user', content: 'Summarize my day.' }], new AbortController().signal);

    expect(orchestrator.processMessage).toHaveBeenCalledWith(user, 'Summarize my day.', undefined, undefined, { primaryProvider: 'ANTHROPIC', fallbackProvider: 'GEMINI' });
  });

  it('keeps the provider choice made when the voice token was requested', async () => {
    const user = { id: 8, customerId: 22 };
    integrations.getElevenLabsConfig.mockResolvedValue({ isEnabled: false, apiKey: '', speechEngineId: '', speechEnginePort: 3101 });
    (service as any).bindings.set('binding-policy', { user, expiresAt: Date.now() + 1000, used: false, policy: { primaryProvider: 'ANTHROPIC', fallbackProvider: 'DISABLED' } });

    await service.bindSession(user, 'conv-policy', 'binding-policy');

    expect((service as any).sessions.get('conv-policy').policy).toEqual({ primaryProvider: 'ANTHROPIC', fallbackProvider: 'DISABLED' });
  });

  it('does not speak an interrupted response', async () => {
    const session: any = { isOpen: true, sendResponse: jest.fn() };
    orchestrator.processMessage.mockResolvedValue({ answer: 'Stale result' });
    (service as any).sessions.set('voice-2', { user: { id: 1, customerId: 1 }, session, lastActive: Date.now(), controller: new AbortController() });
    const controller = new AbortController();
    controller.abort();

    await service.handleTranscript('voice-2', [{ role: 'user', content: 'Cancel the answer' }], controller.signal);

    expect(session.sendResponse).not.toHaveBeenCalled();
  });

  it('aborts pending turn work when a session closes', () => {
    const controller = new AbortController();
    (service as any).sessions.set('voice-3', { user: { id: 1, customerId: 1 }, session: { isOpen: true }, lastActive: Date.now(), controller });

    service.closeSession('voice-3');

    expect(controller.signal.aborted).toBe(true);
    expect((service as any).sessions.has('voice-3')).toBe(false);
  });

  it('rejects a session bind when its one-time binding does not match the authenticated user', async () => {
    (service as any).bindings.set('binding', { user: { id: 4, customerId: 11 }, expiresAt: Date.now() + 1000, used: false });
    await expect(service.bindSession({ id: 4, customerId: 12 }, 'conversation', 'binding')).rejects.toThrow(ForbiddenException);
  });

  it('fails closed when ElevenLabs voice is disabled or unavailable', async () => {
    integrations.getElevenLabsConfig.mockResolvedValue({ isEnabled: false, apiKey: '', speechEngineId: '' });
    await expect(service.getSessionToken({ id: 4, customerId: 12 })).rejects.toThrow('Configure the ElevenLabs API key');

    integrations.getElevenLabsConfig.mockResolvedValue({ isEnabled: false, apiKey: 'key', speechEngineId: '' });
    await expect(service.getSessionToken({ id: 4, customerId: 12 })).rejects.toThrow('ELEVENLABS_SPEECH_ENGINE_ID');

    integrations.getElevenLabsConfig.mockResolvedValue({ isEnabled: false, apiKey: 'key', speechEngineId: 'seng_1' });
    await expect(service.getSessionToken({ id: 4, customerId: 12 })).rejects.toThrow('Enable ElevenLabs');
  });
});

describe('NexusVoiceService callback bridge', () => {
  const integrations: any = { getElevenLabsConfig: jest.fn() };
  const orchestrator: any = { processMessage: jest.fn() };
  const originalPort = process.env.PORT;
  let service: NexusVoiceService;

  beforeEach(() => {
    jest.clearAllMocks();
    mockBridges.length = 0;
    delete process.env.PORT;
    service = new NexusVoiceService(integrations, orchestrator);
  });

  afterEach(() => {
    if (originalPort === undefined) delete process.env.PORT;
    else process.env.PORT = originalPort;
  });

  it('restarts the callback server when only the configured port changes', async () => {
    await (service as any).startSpeechEngineBridge('key', 3101);
    await (service as any).startSpeechEngineBridge('key', 3101);
    expect(mockBridges).toHaveLength(1);

    await (service as any).startSpeechEngineBridge('key', 3102);
    expect(mockBridges).toHaveLength(2);
    expect(mockBridges[0].stop).toHaveBeenCalled();
    expect(mockBridges[1].options.port).toBe(3102);
  });

  it('refuses a callback port that collides with the API listener', async () => {
    await expect((service as any).startSpeechEngineBridge('key', 3000)).rejects.toThrow('must be different from the API port');
    expect(mockBridges).toHaveLength(0);
  });
});
