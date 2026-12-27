import type http from 'node:http';
import { expect, onTestFinished, test } from 'vitest';
import { createSummaly, StatusError } from '@/index.js';
import { defineSummalyPlugin } from '@/plugin/index.js';
import { loopbackAgents } from './helpers/loopback-agent.js';
import { startTestServer } from './helpers/test-server.js';

const work = 'https://skeb.jp/@example/works/42';
const challenge = { 'retry-after': '0', 'set-cookie': 'session=abc==; Secure; HttpOnly; Path=/' };
const html = '<meta property="og:title" content="Example work"><meta property="og:image" content="/work.png">';

async function serve(handler: http.RequestListener) {
	const server = await startTestServer(handler);
	const agent = loopbackAgents(Number(new URL(server.url).port));
	const summarize = createSummaly({ agent });

	onTestFinished(async () => {
		agent.destroy();
		await server.close();
		await summarize.close();
	});

	return summarize;
}

test('Skeb のページが 429 を返したら、同じ URL に有効な Cookie だけを付けて再取得する', async () => {
	const requests: string[] = [];
	const summarize = await serve((req, res) => {
		requests.push(`${req.method} ${req.url} ${req.headers.cookie ?? '-'}`);
		if (req.headers.cookie) {
			res.writeHead(200, { 'content-type': 'text/html' }).end(html);
		} else {
			res.writeHead(429, {
				'retry-after': '0',
				'set-cookie': [
					challenge['set-cookie'],
					'session="invalid value"; Path=/',
					'key=a%2Fb; Domain=.skeb.jp; Path=/@example; Max-Age=60',
					'wrong=path; Path=/@exam',
					'wrong=domain; Domain=example.com',
					'old=previous; Path=/',
					'old=; Path=/; Max-Age=0',
					'old=expired; Expires=Thu, 01 Jan 1970 00:00:00 GMT',
				],
			}).end();
		}
	});

	for (const followRedirects of [true, false]) {
		const result = await summarize(work, { followRedirects });

		expect(result).toMatchObject({ title: 'Example work', thumbnail: 'https://skeb.jp/work.png', url: work });
	}
	const expected = [
		'GET /@example/works/42 -',
		'GET /@example/works/42 key=a%2Fb; session=abc==',
		'HEAD /favicon.ico -',
	];

	expect(requests).toEqual(['HEAD /@example/works/42 -', ...expected, ...expected]);
});

test.each(['session="abc=="', 'session=', 'session=""'])('Cookie の値をそのまま送る（%s）', async pair => {
	const cookies: (string | undefined)[] = [];
	const summarize = await serve((req, res) => {
		cookies.push(req.headers.cookie);
		res.writeHead(429, { ...challenge, 'set-cookie': `${pair}; Secure; Path=/` }).end();
	});

	await expect(summarize(work, { followRedirects: false })).rejects.toMatchObject({ statusCode: 429 });
	expect(cookies).toEqual([undefined, pair]);
});

test('再試行の Cookie は転送先に渡さず、転送後の 429 でも再試行を繰り返さない', async () => {
	const requests: string[] = [];
	const summarize = await serve((req, res) => {
		if (req.method === 'HEAD') {
			res.writeHead(200).end();
			return;
		}
		requests.push(`${req.headers.host}${req.url} ${req.headers.cookie ?? '-'}`);
		if (req.url === '/next') {
			res.writeHead(302, { location: 'https://example.org/end' }).end();
		} else if (req.url === '/end') {
			res.writeHead(302, { location: 'https://skeb.jp/final' }).end();
		} else if (req.headers.cookie) {
			res.writeHead(302, { location: '/next' }).end();
		} else {
			res.writeHead(429, challenge).end();
		}
	});

	await expect(summarize(work)).rejects.toMatchObject({ name: 'StatusError', statusCode: 429 });
	expect(requests).toEqual([
		'skeb.jp/@example/works/42 -',
		'skeb.jp/@example/works/42 session=abc==',
		'skeb.jp/next -',
		'example.org/end -',
		'skeb.jp/final -',
	]);
});

test.each([
	[429, 2],
	[503, 1],
])('HTTP %i が続く場合の GET は %i 回まで', async (statusCode, limit) => {
	let calls = 0;
	const summarize = await serve((_req, res) => {
		calls++;
		res.writeHead(statusCode, challenge).end();
	});

	await expect(summarize(work, { followRedirects: false })).rejects.toMatchObject({ name: 'StatusError', statusCode });
	expect(calls).toBe(limit);
});

test.each<[string, string, http.OutgoingHttpHeaders]>([
	['別のホスト', 'https://skeb.jp.example.org/', challenge],
	['HTTP', 'http://skeb.jp/', challenge],
	['別のポート', 'https://skeb.jp:8443/', challenge],
	['Retry-After がない', work, { 'set-cookie': 'session=abc' }],
	['待ち時間がある', work, { ...challenge, 'retry-after': '1' }],
	['Set-Cookie がない', work, { 'retry-after': '0' }],
	['Cookie が無効', work, { ...challenge, 'set-cookie': ['broken', 'bad name=value', 'x="a b"', 'old=x; Max-Age=0'] }],
])('429 を再試行しない（%s）', async (_case, url, headers) => {
	let calls = 0;
	const summarize = await serve((_req, res) => {
		calls++;
		res.writeHead(429, headers).end();
	});

	await expect(summarize(url, { followRedirects: false })).rejects.toBeInstanceOf(StatusError);
	expect(calls).toBe(1);
});

test('プラグインの汎用 fetch には適用しない', async () => {
	let calls = 0;
	const summarize = await serve((_req, res) => {
		calls++;
		res.writeHead(429, challenge).end();
	});
	const plugin = defineSummalyPlugin({
		name: 'fetch-test',
		test: () => true,
		summarize: async ctx => {
			await ctx.fetch(work);
			return null;
		},
	});

	await expect(summarize(work, { plugins: [plugin], followRedirects: false })).rejects.toMatchObject({ statusCode: 429 });
	expect(calls).toBe(1);
});

test.each([
	['サイズ上限', { contentLengthLimit: 10 }, /maxSize exceeded/],
	['タイムアウト', { operationTimeout: 300 }, /Timeout awaiting 'request'/],
] as const)('再試行時も%sが適用される', async (_case, options, error) => {
	let calls = 0;
	const summarize = await serve((req, res) => {
		calls++;
		if (!req.headers.cookie) {
			res.writeHead(429, challenge).end();
		} else if ('contentLengthLimit' in options) {
			res.writeHead(200, { 'content-type': 'text/html' }).end(html);
		}
	});

	await expect(summarize(work, { ...options, followRedirects: false })).rejects.toThrow(error);
	expect(calls).toBe(2);
});
