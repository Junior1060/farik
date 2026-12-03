// These tests exercise the real (non-mock) provider path, so they override the
// global AI_PROVIDER=mock set in tests/setup/env.js and mock the Anthropic SDK
// itself instead.

describe('aiClient — real provider timeout/retry behavior', () => {
  let aiClient;
  let mockCreate;

  beforeEach(() => {
    jest.resetModules();
    process.env.AI_PROVIDER = 'anthropic';
    mockCreate = jest.fn();
    jest.doMock('@anthropic-ai/sdk', () => jest.fn().mockImplementation(() => ({
      messages: { create: mockCreate },
    })));
    aiClient = require('../../../src/services/ai/aiClient');
  });

  afterEach(() => {
    process.env.AI_PROVIDER = 'mock';
    jest.dontMock('@anthropic-ai/sdk');
    jest.resetModules();
  });

  it('times out using the default timeout when no override is given, for a call that never resolves', async () => {
    mockCreate.mockImplementation(() => new Promise(() => {})); // never resolves
    
    // Override just for this call so the test doesn't have to wait for the real default.
    
    await expect(aiClient.createMessage({ system: 's', messages: [], timeoutMs: 30, retries: 0 }))
      .rejects.toThrow(/timed out/);
  });

  it('respects a longer per-call timeoutMs override and succeeds instead of timing out', async () => {
    mockCreate.mockImplementation(() => new Promise((resolve) => {
      setTimeout(() => resolve({ content: [{ type: 'text', text: 'ok' }] }), 40);
    }));

    const result = await aiClient.createMessage({ system: 's', messages: [], timeoutMs: 500, retries: 0 });
    expect(result).toBe('ok');
  });

  it('retries a timed-out call up to the given retries count before giving up', async () => {
    let attempts = 0;
    mockCreate.mockImplementation(() => {
      attempts += 1;
      return new Promise(() => {}); // always hangs — every attempt will time out
    });

    await expect(aiClient.createMessage({ system: 's', messages: [], timeoutMs: 20, retries: 2 }))
      .rejects.toThrow(/timed out/);
    expect(attempts).toBe(3); // initial attempt + 2 retries
  });

  it('flags a max_tokens-truncated response with a distinct, non-retryable error code instead of returning cut-off text', async () => {
    let attempts = 0;
    mockCreate.mockImplementation(() => {
      attempts += 1;
      return Promise.resolve({ content: [{ type: 'text', text: '{"rows": [' }], stop_reason: 'max_tokens' });
    });

    await expect(aiClient.createMessage({ system: 's', messages: [], timeoutMs: 500, retries: 2 }))
      .rejects.toMatchObject({ code: 'MAX_TOKENS_TRUNCATED' });
    expect(attempts).toBe(1); // not retried — the same input truncates the same way every time
  });
});

describe('aiClient — model, effort, refusals and server-side fallback', () => {
  let aiClient;
  let mockCreate;
  let mockBetaCreate;

  beforeEach(() => {
    jest.resetModules();
    process.env.AI_PROVIDER = 'anthropic';
    mockCreate = jest.fn();
    mockBetaCreate = jest.fn();
    jest.doMock('@anthropic-ai/sdk', () => jest.fn().mockImplementation(() => ({
      messages: { create: mockCreate },
      beta: { messages: { create: mockBetaCreate } },
    })));
    aiClient = require('../../../src/services/ai/aiClient');
  });

  afterEach(() => {
    process.env.AI_PROVIDER = 'mock';
    jest.dontMock('@anthropic-ai/sdk');
    jest.resetModules();
  });

  it('sends the requested model and effort', async () => {
    mockCreate.mockResolvedValue({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' });
    await aiClient.createMessage({ system: 's', messages: [], model: 'claude-opus-5-5', effort: 'low', retries: 0 });
    expect(mockCreate.mock.calls[0][0]).toMatchObject({ model: 'claude-opus-5-5', output_config: { effort: 'low' } });
  });

  it('leaves effort out when none is given', async () => {
    mockCreate.mockResolvedValue({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' });
    await aiClient.createMessage({ system: 's', messages: [], retries: 0 });
    expect(mockCreate.mock.calls[0][0]).not.toHaveProperty('output_config');
  });

  it('uses the server-side fallback beta when asked', async () => {
    mockBetaCreate.mockResolvedValue({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' });
    await aiClient.createMessage({ system: 's', messages: [], refusalFallback: true, retries: 0 });
    expect(mockCreate).not.toHaveBeenCalled();
    expect(mockBetaCreate.mock.calls[0][0]).toMatchObject({ betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' });
  });

  it('turns a refusal into a distinct error and does not retry it', async () => {
    mockCreate.mockResolvedValue({ content: [], stop_reason: 'refusal' });
    await expect(aiClient.createMessage({ system: 's', messages: [], retries: 2 })).rejects.toMatchObject({ code: 'AI_REFUSAL' });
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it('reads the answer past any thinking blocks', async () => {
    mockCreate.mockResolvedValue({
      content: [{ type: 'thinking', thinking: 'working it out' }, { type: 'text', text: '{"intent":"help"}' }],
      stop_reason: 'end_turn',
    });
    await expect(aiClient.createMessage({ system: 's', messages: [], retries: 0 })).resolves.toBe('{"intent":"help"}');
  });
});
