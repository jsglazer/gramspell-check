import { requestUrl } from 'obsidian';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callClaude, TURN_TIMEOUT_MS, type CallOptions } from '../src/claude';

const request = vi.mocked(requestUrl as unknown as (p: { body: string }) => Promise<unknown>);

const opts: CallOptions = {
	apiKey: 'k',
	model: 'claude-sonnet-5-5',
	effort: 'low',
	system: 'sys',
	user: 'hello',
	schema: null,
};

/** A whole streamed answer, as requestUrl returns it. */
function answer(text: string, stopReason: string, extra: Record<string, unknown> = {}) {
	const events: Array<Record<string, unknown>> = [
		{
			type: 'message_start',
			message: {
				id: 'm',
				type: 'message',
				role: 'assistant',
				model: 'claude-sonnet-5-5',
				content: [],
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 10, output_tokens: 0 },
			},
		},
		{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
		{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
		{ type: 'content_block_stop', index: 0 },
		{
			type: 'message_delta',
			delta: { stop_reason: stopReason, stop_sequence: null, ...extra },
			usage: { output_tokens: 5 },
		},
		{ type: 'message_stop' },
	];
	const body = events
		.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`)
		.join('');
	return {
		status: 200,
		headers: { 'content-type': 'text/event-stream' },
		arrayBuffer: new TextEncoder().encode(body).buffer,
	};
}

beforeEach(() => {
	vi.stubGlobal('window', globalThis);
	request.mockReset();
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe('callClaude', () => {
	it('returns the text and token use', async () => {
		request.mockResolvedValueOnce(answer('hi', 'end_turn'));
		expect(await callClaude(opts)).toEqual({
			text: 'hi',
			usage: '10 in (0 cached) · 5 out',
			searches: 0,
		});
	});

	it('reports a refusal', async () => {
		request.mockResolvedValueOnce(answer('', 'refusal'));
		await expect(callClaude(opts)).rejects.toThrow('Claude declined this request');
	});

	it('names the category of a refusal', async () => {
		request.mockResolvedValueOnce(
			answer('', 'refusal', {
				stop_details: { type: 'refusal', category: 'bio', explanation: null },
			}),
		);
		await expect(callClaude(opts)).rejects.toThrow('(category: bio)');
	});

	it('says "unspecified" when a refusal has no category', async () => {
		request.mockResolvedValueOnce(answer('', 'refusal'));
		await expect(callClaude(opts)).rejects.toThrow('(category: unspecified)');
	});

	it('reports a cut-off answer', async () => {
		request.mockResolvedValueOnce(answer('{"a', 'max_tokens'));
		await expect(callClaude(opts)).rejects.toThrow('cut off');
	});

	it('resumes a paused turn with the assistant content and adds up the usage', async () => {
		request
			.mockResolvedValueOnce(answer('part', 'pause_turn'))
			.mockResolvedValueOnce(answer('done', 'end_turn'));
		const res = await callClaude(opts);
		expect(res.text).toBe('done');
		expect(res.usage).toBe('20 in (0 cached) · 10 out');
		const second = JSON.parse(request.mock.calls[1][0].body) as {
			messages: Array<{ role: string; content: unknown }>;
		};
		expect(second.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
		expect(second.messages[1].content).toMatchObject([{ type: 'text', text: 'part' }]);
	});

	it('gives up after too many paused turns', async () => {
		request.mockImplementation(() => Promise.resolve(answer('part', 'pause_turn')));
		await expect(callClaude(opts)).rejects.toThrow('too many search rounds');
		expect(request).toHaveBeenCalledTimes(5);
	});

	it('rejects at once when cancelled during a hung request, without retrying', async () => {
		request.mockReturnValue(new Promise(() => {}));
		const ctl = new AbortController();
		const call = callClaude({ ...opts, signal: ctl.signal });
		await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
		ctl.abort();
		await expect(call).rejects.toThrow('cancelled');
		expect(request).toHaveBeenCalledTimes(1);
	});

	it('sends nothing when already cancelled', async () => {
		await expect(callClaude({ ...opts, signal: AbortSignal.abort() })).rejects.toThrow('cancelled');
		expect(request).not.toHaveBeenCalled();
	});

	it('times out a hung request once, without retrying', async () => {
		vi.useFakeTimers();
		request.mockReturnValue(new Promise(() => {}));
		const failed = expect(callClaude(opts)).rejects.toThrow('took too long');
		await vi.advanceTimersByTimeAsync(TURN_TIMEOUT_MS);
		await failed;
		expect(request).toHaveBeenCalledTimes(1);
	});
});
