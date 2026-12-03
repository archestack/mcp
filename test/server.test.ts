// The server runs the way users run it: the built bin spawned over stdio by an MCP client, and the
// built HTTP handler the Worker serves. A local HTTP server stands in for archestack.com and
// answers with recorded responses (test/fixtures, refreshed with `npm run fixtures`).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import type * as ApiModule from '../src/api.js';
import type * as HttpModule from '../src/http.js';
import type * as SharedModule from '../src/shared.js';

// The built files, as the Worker bundles them (typed from their sources).
const built = (file: string) => import(new URL(`../dist/${file}`, import.meta.url).href);
const { createApi } = (await built('api.js')) as typeof ApiModule;
const { createHttpHandler } = (await built('http.js')) as typeof HttpModule;

const fixtures = new URL('./fixtures/', import.meta.url);
const recorded = JSON.parse(await readFile(new URL('projects.json', fixtures), 'utf8')) as {
  projects: {
    id: string;
    list: string;
    category: string;
    score: number;
    license_family: string;
    arm64: boolean;
    demo: string | null;
  }[];
};
const failOnce = new Set<string>(); // paths that answer 503 the first time
const replace = new Map<string, unknown>(); // paths that answer this body instead of the recording

let api: Server;
let apiUrl: string;
let registryUrl: string;
let client: Client;

before(async () => {
  api = createServer(async (req, res) => {
    // The official MCP Registry's record of one version: /v0.1/servers/{name}/versions/{version}.
    const official = (req.url ?? '').match(/^\/v0\.1\/servers\/([^/]+)\/versions\/([^/]+)$/);
    if (official) {
      const file = `${decodeURIComponent(official[1]!).replace('/', '__')}@${official[2]}.json`;
      const body = await readFile(new URL(`registry/${file}`, fixtures), 'utf8').catch(() => null);
      return void (body === null ? res.writeHead(404).end() : res.writeHead(200).end(body));
    }
    const path = (req.url ?? '').replace(/^\/api\/v1\//, '');
    if (failOnce.delete(path)) return void res.writeHead(503).end();
    const body = replace.has(path)
      ? JSON.stringify(replace.get(path))
      : await readFile(new URL(path, fixtures), 'utf8').catch(() => null);
    if (body === null) return void res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'application/json' }).end(body);
  });
  await new Promise<void>((done) => api.listen(0, '127.0.0.1', done));
  const { port } = api.address() as AddressInfo;
  apiUrl = `http://127.0.0.1:${port}/api/v1/`;
  registryUrl = `http://127.0.0.1:${port}/`;
  client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('../dist/index.js', import.meta.url))],
      env: { PATH: process.env.PATH ?? '', ARCHESTACK_API_URL: apiUrl },
    }),
  );
});

after(async () => {
  await client.close();
  api.close();
});

async function call(name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  const [first] = result.content as { type: string; text: string }[];
  return { isError: result.isError === true, text: first!.text };
}

async function answer(name: string, args: Record<string, unknown>) {
  const { isError, text } = await call(name, args);
  assert.equal(isError, false, text);
  return JSON.parse(text);
}

describe('archestack-mcp over stdio', () => {
  it('lists eleven read-only tools', async () => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), [
      'alternatives_to',
      'check_repo',
      'compare',
      'deploy_facts',
      'explain_category',
      'get_project',
      'how_to_apply',
      'recommend_stack',
      'search_projects',
      'top_in_category',
      'trending',
    ]);
    assert.ok(
      tools.every(
        (t) => t.annotations?.readOnlyHint === true && t.annotations.destructiveHint === false,
      ),
    );
  });

  it('every answer carries the same JSON as structuredContent and as text', async () => {
    const result = await client.callTool({
      name: 'get_project',
      arguments: { project: 'Qdrant' },
    });
    const [first] = result.content as { text: string }[];
    assert.deepEqual(result.structuredContent, JSON.parse(first!.text));
    assert.equal((result.structuredContent as { id: string }).id, 'best-of-ai/qdrant');
  });

  it('search_projects ranks word matches and keeps to the GPU filter', async () => {
    const body = await answer('search_projects', {
      query: 'vector database',
      no_gpu: true,
      limit: 5,
    });
    assert.equal(body.results[0].category, 'Vector databases');
    assert.ok(body.results.every((p: { gpu: string }) => ['none', 'optional'].includes(p.gpu)));
    assert.match(body.source, /archestack\.com/);
  });

  it('search_projects puts an exact name first, then what a project is over its tagline', async () => {
    const named = await answer('search_projects', { query: 'Qdrant', limit: 3 });
    assert.equal(named.results[0].id, 'best-of-ai/qdrant');
    const kind = await answer('search_projects', { query: 'coding agent', limit: 5 });
    assert.equal(kind.results[0].category, 'Coding agents and assistants');
    const top = recorded.projects
      .filter((p) => p.list === 'best-of-vibe-coding' && p.category === 'coding-agents')
      .sort((a, b) => b.score - a.score)[0]!;
    assert.equal(kind.results[0].id, top.id);
  });

  it('search_projects without words returns every project that passes the filters', async () => {
    const filters = { list: 'best-of-ai', license: 'permissive', arm64: true, has_demo: true };
    const body = await answer('search_projects', { ...filters, limit: 25 });
    const expected = recorded.projects.filter(
      (p) => p.list === 'best-of-ai' && p.license_family === 'permissive' && p.arm64 && p.demo,
    );
    const ids = new Set(expected.map((p) => p.id));
    const scores = body.results.map((p: { score: number }) => p.score);
    assert.ok(expected.length > 0);
    assert.equal(body.total, expected.length);
    assert.equal(body.results.length, Math.min(25, expected.length));
    assert.ok(body.results.every((p: { id: string }) => ids.has(p.id)));
    assert.deepEqual(
      scores,
      [...scores].sort((a, b) => b - a),
    );
  });

  it('get_project finds a project by name', async () => {
    const body = await answer('get_project', { project: 'Qdrant' });
    assert.equal(body.id, 'best-of-ai/qdrant');
    assert.equal(body.category.id, 'vector-db');
    assert.ok(body.review.summary.length > 0);
  });

  it('get_project names close matches for an unknown project', async () => {
    const { isError, text } = await call('get_project', { project: 'qdran' });
    assert.equal(isError, true);
    assert.match(text, /No project "qdran".*best-of-ai\/qdrant/);
  });

  it('check_repo gives license, upkeep, failed safety checks and higher-ranked picks', async () => {
    const body = await answer('check_repo', {
      repo: 'https://github.com/ruvnet/ruflo/tree/main/v3',
    });
    const row = recorded.projects.find((p) => p.id === 'best-of-vibe-coding/ruflo')!;
    assert.equal(body.listed, true);
    assert.equal(body.id, row.id);
    assert.equal(body.safety.all_pass, false);
    assert.ok(body.safety.failed.length > 0);
    assert.ok(body.safety.failed.every((c: { evidence: string[] }) => Array.isArray(c.evidence)));
    assert.ok(body.safety.passed < body.safety.applicable);
    assert.match(body.safety.details, /#safety-checks$/);
    const places = body.ranked_higher.map((p: { place: number }) => p.place);
    assert.equal(places.length, 3);
    assert.deepEqual(
      places,
      [...places].sort((a: number, b: number) => a - b),
    );
    const same = new Set(
      recorded.projects.filter((p) => p.category === row.category).map((p) => p.id),
    );
    assert.ok(body.ranked_higher.every((p: { id: string }) => same.has(p.id)));
  });

  it('check_repo reads owner/repo and a .git link; a repo it does not list gets a suggest link', async () => {
    const clean = await answer('check_repo', { repo: 'github.com/yamadashy/repomix.git' });
    assert.equal(clean.safety.all_pass, true);
    assert.deepEqual(clean.safety.failed, []);
    const unlisted = await answer('check_repo', { repo: 'sindresorhus/ky' });
    assert.equal(unlisted.listed, false);
    assert.equal(unlisted.repo, 'sindresorhus/ky');
    assert.match(unlisted.suggest, /^https:\/\/github\.com\/archestack\//);
    const { isError, text } = await call('check_repo', { repo: 'not a repo' });
    assert.equal(isError, true);
    assert.match(text, /not a GitHub repo/);
  });

  it('deploy_facts gives what it takes to run a project, and null for what is not known', async () => {
    const body = await answer('deploy_facts', { project: 'Open WebUI' });
    assert.equal(body.id, 'best-of-ai/open-webui');
    assert.equal(typeof body.docker, 'boolean');
    assert.ok(Array.isArray(body.needs) && body.needs.length > 0);
    assert.ok('ram_min_gb' in body && 'web_port' in body && 'releases_12m' in body);
    assert.match(body.source_url, /^https:\/\/archestack\.com\//);
  });

  it('deploy_facts carries the pinned start command and variable names, null when there is none', async () => {
    const body = await answer('deploy_facts', { project: 'Open WebUI' });
    assert.ok(body.setup, 'Open WebUI has a setup in the recorded API');
    assert.match(body.setup.command, /docker compose up|docker run/);
    assert.match(body.setup.source, /^https:\/\/github\.com\//);
    assert.ok(body.setup.release.length > 0);
    assert.ok(
      body.setup.env.every(
        (e: { name: string; secret: boolean }) =>
          typeof e.name === 'string' && typeof e.secret === 'boolean',
      ),
    );
    const none = await answer('deploy_facts', { project: 'Qdrant' });
    assert.ok('setup' in none);
    assert.ok(none.setup === null || typeof none.setup.command === 'string');
  });

  it('deploy_facts flags a start command when a newer release came out after it was read', async () => {
    const { withStaleFlag } = (await built('shared.js')) as typeof SharedModule;
    const setup = {
      kind: 'compose' as const,
      command: 'docker compose up -d',
      source: 'https://github.com/o/r/blob/v1/docker-compose.yaml',
      release: 'v1',
      checked: '2026-11-19',
      env: [],
      ports: [80],
    };
    const fresh = withStaleFlag(setup, '2026-11-17');
    assert.equal(fresh?.stale, false);
    assert.ok(!('stale_note' in fresh!));
    assert.equal(withStaleFlag(setup, '2026-11-19')?.stale, false, 'same day is not flagged');
    const stale = withStaleFlag(setup, '2026-11-20');
    assert.equal(stale?.stale, true);
    assert.match(stale!.stale_note!, /2026-11-20.*2026-11-19.*v1/);
    assert.equal(withStaleFlag(setup, null)?.stale, false);
    assert.equal(withStaleFlag(null, '2026-11-20'), null);
    const body = await answer('deploy_facts', { project: 'Open WebUI' });
    assert.equal(typeof body.setup.stale, 'boolean');
  });

  it('top_in_category takes a category title and a limit', async () => {
    const body = await answer('top_in_category', { category: 'Vector databases', limit: 3 });
    assert.equal(body.id, 'vector-db');
    assert.deepEqual(
      body.projects.map((p: { place: number }) => p.place),
      [1, 2, 3],
    );
  });

  it('top_in_category lists the categories when it does not know one', async () => {
    const { isError, text } = await call('top_in_category', { category: 'spreadsheets' });
    assert.equal(isError, true);
    assert.match(text, /No category "spreadsheets"\. Categories: .*best-of-ai\/vector-db/);
  });

  it('compare puts projects side by side', async () => {
    const body = await answer('compare', { projects: ['Open WebUI', 'librechat'] });
    assert.deepEqual(
      body.projects.map((p: { id: string }) => p.id),
      ['best-of-ai/open-webui', 'best-of-ai/librechat'],
    );
    assert.ok(
      body.projects.every((p: { score_parts: object }) => Object.keys(p.score_parts).length > 0),
    );
  });

  it('alternatives_to answers through one failed request', async () => {
    failOnce.add('alternatives/cursor.json');
    const body = await answer('alternatives_to', { product: 'cursor' });
    assert.equal(body.product, 'Cursor');
    assert.ok(body.picks.length > 0);
    assert.equal(failOnce.size, 0);
  });

  it('every tool gives each project its source_url and checked_at', async () => {
    const answers = await Promise.all([
      answer('search_projects', { query: 'vector database', limit: 5 }).then((b) => b.results),
      answer('get_project', { project: 'Qdrant' }).then((b) => [b]),
      answer('top_in_category', { category: 'vector-db', limit: 5 }).then((b) => b.projects),
      answer('compare', { projects: ['Open WebUI', 'librechat'] }).then((b) => b.projects),
      answer('alternatives_to', { product: 'Cursor' }).then((b) => b.picks),
      answer('recommend_stack', { problem: 'search', layers: ['vector-db'] }).then(
        (b) => b.layers[0].picks,
      ),
      answer('trending', { limit: 5 }).then((b) => b.projects),
      answer('explain_category', { category: 'vector-db' }).then((b) => b.leaders),
      answer('how_to_apply', { project: 'Qdrant', no_gpu: true }).then((b) => [
        b,
        ...b.alternatives_that_fit.map((p: object) => ({ ...p, checked_at: b.checked_at })),
      ]),
    ]);
    for (const projects of answers) {
      assert.ok(projects.length > 0);
      for (const p of projects as { id: string; source_url: string; checked_at: string }[]) {
        const [list, id] = p.id.split('/');
        assert.equal(p.source_url, `https://archestack.com/${list}/projects/${id}/`);
        assert.match(p.checked_at, /^\d{4}-\d{2}-\d{2}$/);
      }
    }
  });

  it('recommend_stack gives ranked picks per named layer that pass the filters, with why and trade-offs', async () => {
    const body = await answer('recommend_stack', {
      problem: 'semantic search over a product catalog',
      layers: ['vector databases', 'chat ui'],
      no_gpu: true,
      license: 'permissive',
      picks: 3,
    });
    assert.deepEqual(
      body.layers.map((l: { category: string }) => l.category),
      ['best-of-ai/vector-db (Vector databases)', 'best-of-ai/chat-ui (Chat UIs)'],
    );
    const expected = recorded.projects
      .filter(
        (p) =>
          p.list === 'best-of-ai' &&
          p.category === 'vector-db' &&
          p.license_family === 'permissive' &&
          ['none', 'optional'].includes((p as { gpu?: string }).gpu ?? ''),
      )
      .map((p) => p.id);
    const [vector] = body.layers;
    assert.equal(vector.passing_filters, expected.length);
    assert.ok(vector.picks.every((p: { id: string }) => expected.includes(p.id)));
    const qdrant = vector.picks.find((p: { id: string }) => p.id === 'best-of-ai/qdrant');
    assert.ok(qdrant.why.length > 0 && qdrant.trade_offs.length > 0);
    assert.ok(Array.isArray(qdrant.matches));
    assert.match(body.next, /how_to_apply/);
  });

  it('recommend_stack picks layers from the problem and skips what the user rules out', async () => {
    const body = await answer('recommend_stack', {
      problem: 'chat with our PDF documents on a laptop, no cloud',
    });
    const cats = body.layers.map((l: { category: string }) => l.category.split(' ')[0]);
    assert.ok(cats.includes('best-of-ai/rag-knowledge'), cats.join());
    assert.ok(cats.includes('best-of-ai/chat-ui'), cats.join());
    assert.ok(!cats.some((c: string) => c.endsWith('cloud-reference')), cats.join());
    const { isError, text } = await call('recommend_stack', { problem: 'qqqq zzzz' });
    assert.equal(isError, true);
    assert.match(text, /No category on Archestack matches.*best-of-ai\/vector-db/);
  });

  it('recommend_stack reads "server" as where it runs, not as the MCP server category', async () => {
    const plain = await answer('recommend_stack', {
      problem: 'chatbot for customer support on my own server',
    });
    const why = plain.layers.map((l: { picked_because: string }) => l.picked_because);
    assert.ok(why.length > 0, 'a layer is picked');
    assert.ok(!why.some((w: string) => /server/.test(w)), why.join(' | '));
    assert.ok(
      why.every((w: string) => w.startsWith('the problem names it')),
      `a guessed layer next to a named one: ${why.join(' | ')}`,
    );
    const mcp = await answer('recommend_stack', { problem: 'MCP server for Jira' });
    const mcpCats = mcp.layers.map((l: { category: string }) => l.category.split(' ')[0]);
    assert.ok(
      mcpCats.some((c: string) => c.includes('mcp')),
      mcpCats.join(),
    );
  });

  it('recommend_stack gives a RAG problem its vector database, and ChatGPT a chat UI', async () => {
    const layersOf = async (problem: string) =>
      (await answer('recommend_stack', { problem })).layers.map(
        (l: { category: string }) => l.category.split(' ')[0],
      );
    const rag = await layersOf('local RAG with no cloud');
    for (const id of ['best-of-ai/rag-knowledge', 'best-of-ai/vector-db'])
      assert.ok(rag.includes(id), rag.join());
    const gpt = await layersOf('self-hosted ChatGPT for my team');
    assert.ok(gpt.includes('best-of-ai/chat-ui'), gpt.join());
  });

  it('recommend_stack: "text to speech" ranks voice generators first, "transcribe" the transcribers', async () => {
    const firstPick = async (problem: string) => {
      const body = await answer('recommend_stack', { problem, picks: 3 });
      return body.layers[0].picks.map((p: { id: string }) => p.id);
    };
    const say = await firstPick('text to speech server for my app');
    assert.ok(!say.includes('best-of-ai/whisper-cpp'), say.join());
    assert.ok(
      say.some((id: string) => /kokoro|pocket-tts|voicebox/.test(id)),
      say.join(),
    );
    const hear = await firstPick('speech to text for my meetings');
    assert.ok(hear.includes('best-of-ai/whisper-cpp'), hear.join());
  });

  it('recommend_stack: "generate images" puts diffusion tools before video makers', async () => {
    const body = await answer('recommend_stack', {
      problem: 'generate images on my own GPU',
      picks: 3,
    });
    const ids = body.layers[0].picks.map((p: { id: string }) => p.id);
    assert.ok(/comfyui|invokeai/.test(ids[0]), ids.join());
    assert.ok(!ids.slice(0, 2).some((id: string) => /moneyprinter/.test(id)), ids.join());
    const video = await answer('recommend_stack', {
      problem: 'make short videos from a topic',
      picks: 3,
    });
    assert.ok(
      video.layers[0].picks.some((p: { id: string }) => /moneyprinter/.test(p.id)),
      'video problems keep video makers',
    );
  });

  it('recommend_stack says so when the problem is outside the catalog, not a guess from shared words', async () => {
    for (const problem of [
      'login and single sign-on for my internal apps',
      'build forms and collect survey answers',
    ]) {
      const { isError, text } = await call('recommend_stack', { problem });
      assert.equal(isError, true, `${problem}: ${text.slice(0, 200)}`);
      assert.match(text, /No category on Archestack matches/);
    }
    // a problem with a layer that names it, or two words one project matches, still answers
    const ok = await answer('recommend_stack', { problem: 'self-hosted alternative to Zapier' });
    assert.ok(ok.layers.length > 0);
  });

  it('recommend_stack: pronouns and small words in a problem never count as a match', async () => {
    const problem = 'watch my sites and alert me when they go down, then page us through chat';
    const { isError, text } = await call('recommend_stack', { problem });
    const body = isError ? { layers: [] } : JSON.parse(text);
    const small = /^(they|them|their|when|then|through|down|us|all|also|this)$/;
    for (const layer of body.layers) {
      for (const pick of layer.picks) {
        assert.ok(
          !pick.matches.some((m: string) => small.test(m)),
          `${pick.id} matched on ${pick.matches.join()}`,
        );
      }
    }
    assert.ok(
      isError || !body.layers.some((l: { why: string }) => /\b(they|when|through)\b/.test(l.why)),
    );
  });

  it('recommend_stack: "offline" adds no model runtime, "data" no backend, Notion and fine-tune name their layer', async () => {
    const layersOf = async (problem: string) =>
      (await answer('recommend_stack', { problem })).layers.map(
        (l: { category: string }) => l.category.split(' ')[0],
      );
    const meetings = await layersOf('transcribe meetings offline');
    assert.deepEqual(meetings, ['best-of-ai/voice']);
    const offline = await layersOf('run models offline on my laptop');
    assert.ok(offline.includes('best-of-ai/model-serving'), offline.join());
    const pdfs = await layersOf('chat with my PDFs locally without sending data to OpenAI');
    assert.ok(
      !pdfs.some((c: string) => c.includes('backends') || c.includes('data-tools')),
      pdfs.join(),
    );
    assert.ok(pdfs.includes('best-of-ai/rag-knowledge'), pdfs.join());
    const notion = await layersOf('self-hosted alternative to Notion AI');
    assert.ok(notion.includes('best-of-ai/rag-knowledge'), notion.join());
    const tune = await layersOf('fine tune a small model on my data');
    assert.ok(tune.includes('best-of-ai/training'), tune.join());
  });

  it('trending ranks by stars gained and sums the categories gaining', async () => {
    const rising = JSON.parse(await readFile(new URL('rising.json', fixtures), 'utf8'));
    const body = await answer('trending', { limit: 40 });
    assert.equal(body.from, rising.week.from);
    assert.equal(body.total, rising.week.projects.length);
    const gains = body.projects.map((p: { stars_gained: number }) => p.stars_gained);
    assert.deepEqual(
      gains,
      [...gains].sort((a, b) => b - a),
    );
    const [lead] = body.categories_gaining;
    const inLead = body.projects.filter((p: { category: string }) => p.category === lead.category);
    assert.equal(lead.projects, inLead.length);
    assert.equal(
      lead.stars_gained,
      inLead.reduce((n: number, p: { stars_gained: number }) => n + p.stars_gained, 0),
    );
    assert.ok(body.categories_gaining.length <= 8);
    const month = await answer('trending', { window: 'month', list: 'best-of-ai', limit: 3 });
    assert.equal(month.from, rising.month.from);
    assert.ok(month.projects.every((p: { id: string }) => p.id.startsWith('best-of-ai/')));
    const top = rising.week.projects[0];
    const one = await answer('trending', { category: top.category.id, list: top.list });
    assert.ok(
      one.projects.every((p: { category: string }) => p.category.includes(top.category.id)),
    );
    assert.equal(one.projects[0].id, top.id);
  });

  it('explain_category maps a field: leaders, mix, best pick per need, thin spots', async () => {
    const body = await answer('explain_category', { category: 'Vector databases' });
    const rows = recorded.projects.filter(
      (p) => p.list === 'best-of-ai' && p.category === 'vector-db',
    );
    assert.equal(body.category, 'best-of-ai/vector-db (Vector databases)');
    assert.equal(body.leaders[0].place, 1);
    const sum = (o: Record<string, number>) => Object.values(o).reduce((n, v) => n + v, 0);
    assert.equal(sum(body.mix.license), rows.length);
    assert.equal(sum(body.mix.gpu), rows.length);
    assert.equal(body.best_for.permissive.id, 'best-of-ai/milvus');
    assert.ok(Array.isArray(body.thin_spots));
    assert.ok(body.leaders.find((l: { id: string }) => l.id === 'best-of-ai/qdrant').strength);
    assert.ok(body.rising_this_week.projects.length >= 0);
  });

  it('how_to_apply checks each limit, gives setup and pitfalls, and fitting alternatives', async () => {
    const body = await answer('how_to_apply', {
      project: 'Qdrant',
      use_case: 'semantic search over a product catalog',
      no_gpu: true,
      arm64: true,
      ram_gb: 4,
      permissive_only: true,
    });
    assert.deepEqual(
      body.checks.map((c: { ok: boolean | null }) => c.ok),
      [true, true, null, true],
    );
    assert.match(body.verdict, /^fits, but unknown: fits in 4 GB RAM/);
    assert.match(body.setup.command.command, /docker run/);
    assert.ok(body.pitfalls.length > 0);
    assert.ok(body.use_case.strengths.length > 0);
    assert.ok(
      body.alternatives_that_fit.every(
        (p: { id: string; gpu: string; arm64: boolean }) =>
          p.id !== 'best-of-ai/qdrant' && ['none', 'optional'].includes(p.gpu) && p.arm64,
      ),
    );
    const gpu = await answer('how_to_apply', { project: 'best-of-ai/ai-toolkit', no_gpu: true });
    assert.match(gpu.verdict, /^does not fit: runs without a GPU/);
    const none = await answer('how_to_apply', { project: 'Qdrant' });
    assert.match(none.verdict, /^no limits given/);
  });

  it('refuses a document that does not match the published schema', async () => {
    replace.set('projects/best-of-ai/chroma.json', { id: 'best-of-ai/chroma', score: 'high' });
    const { isError, text } = await call('get_project', { project: 'best-of-ai/chroma' });
    assert.equal(isError, true);
    assert.match(text, /does not match the published project schema/);
  });
});

describe('remote server over HTTP', () => {
  let limited = false;
  const handle = (request: Request) =>
    createHttpHandler(
      createApi(apiUrl, '0.0.0-test'),
      '0.0.0-test',
      registryUrl,
    )(request, {
      limiter: { limit: async () => ({ success: !limited }) },
      openaiChallenge: 'token-123',
    });
  const endpoint = new URL('https://mcp.test/mcp');
  const post = (body: object, headers: Record<string, string> = {}) =>
    handle(
      new Request(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...headers,
        },
        body: JSON.stringify(body),
      }),
    );

  it('answers an MCP client: list tools, then call one', async () => {
    const remote = new Client({ name: 'test', version: '1.0.0' });
    await remote.connect(
      new StreamableHTTPClientTransport(endpoint, {
        fetch: (url, init) => handle(new Request(url, init)),
      }),
    );
    const { tools } = await remote.listTools();
    assert.equal(tools.length, 11);
    const result = await remote.callTool({ name: 'get_project', arguments: { project: 'Qdrant' } });
    const [first] = result.content as { text: string }[];
    assert.equal(JSON.parse(first!.text).id, 'best-of-ai/qdrant');
    await remote.close();
  });

  it('answers the 2025 handshake a plain HTTP client sends', async () => {
    const res = await post({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'curl', version: '1' },
      },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.match(await res.text(), /"serverInfo":\{"name":"archestack"/);
  });

  it('turns a client away with 429 past the rate limit', async () => {
    limited = true;
    const res = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    limited = false;
    assert.equal(res.status, 429);
    assert.equal(res.headers.get('retry-after'), '60');
  });

  it('sends people who open the bare address to the docs', async () => {
    const res = await handle(new Request('https://mcp.test/'));
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), 'https://archestack.com/api/#mcp');
  });

  it('serves the ChatGPT domain challenge as the bare token', async () => {
    const res = await handle(new Request('https://mcp.test/.well-known/openai-apps-challenge'));
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'token-123');
  });

  it('serves a Server Card and an AI Catalog that match server.json and point at each other', async () => {
    const manifest = JSON.parse(
      await readFile(fileURLToPath(new URL('../server.json', import.meta.url)), 'utf8'),
    );
    const res = await handle(new Request('https://mcp.test/mcp/server-card'));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/mcp-server-card+json');
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    const card = await res.json();
    assert.equal(card.name, manifest.name);
    assert.equal(card.version, '0.0.0-test'); // the version the handler was built with
    assert.equal(card.description, manifest.description);
    assert.equal(card.websiteUrl, manifest.websiteUrl);
    assert.deepEqual(card.repository, manifest.repository);
    assert.equal(card.remotes[0].type, manifest.remotes[0].type);
    assert.equal(card.remotes[0].url, manifest.remotes[0].url);

    const catalogRes = await handle(new Request('https://mcp.test/.well-known/ai-catalog.json'));
    assert.equal(catalogRes.status, 200);
    assert.equal(catalogRes.headers.get('content-type'), 'application/ai-catalog+json');
    const catalog = await catalogRes.json();
    assert.equal(catalog.entries[0].type, 'application/mcp-server-card+json');
    assert.equal(catalog.entries[0].url, 'https://mcp.archestack.com/mcp/server-card');

    const post = await handle(new Request('https://mcp.test/mcp/server-card', { method: 'POST' }));
    assert.equal(post.status, 405);
  });

  it('serves the allowlist as a v0.1 MCP registry, each entry the official record of the checked version', async () => {
    const list = await handle(new Request('https://mcp.test/registry/v0.1/servers'));
    assert.equal(list.status, 200);
    assert.equal(list.headers.get('access-control-allow-origin'), '*');
    const { servers, metadata } = await list.json();
    assert.equal(metadata.count, servers.length);
    const names = servers.map((e: { server: { name: string } }) => e.server.name);
    assert.deepEqual(names.sort(), [
      'io.github.ChromeDevTools/chrome-devtools-mcp',
      'io.github.yamadashy/repomix',
    ]);
    const one = await handle(
      new Request(
        'https://mcp.test/registry/v0.1/servers/io.github.yamadashy%2Frepomix/versions/latest',
      ),
    );
    const entry = await one.json();
    assert.equal(entry.server.version, '1.18.1');
    assert.equal(
      entry._meta['com.archestack/safety'].passed,
      entry._meta['com.archestack/safety'].applicable,
    );
    const missing = await handle(
      new Request(
        'https://mcp.test/registry/v0.1/servers/io.github.yamadashy%2Frepomix/versions/0.0.1',
      ),
    );
    assert.equal(missing.status, 404);
  });

  it('gives Claude Code a managed-mcp.json and an allowlist with the same pinned commands', async () => {
    const managed = await (
      await handle(new Request('https://mcp.test/allowlist/claude/managed-mcp.json'))
    ).json();
    assert.deepEqual(managed.mcpServers.repomix, {
      type: 'stdio',
      command: 'npx',
      args: ['-y', 'repomix@1.18.1', '--mcp'],
    });
    const settings = await (
      await handle(new Request('https://mcp.test/allowlist/claude/managed-settings.json'))
    ).json();
    assert.equal(settings.allowManagedMcpServersOnly, true);
    assert.deepEqual(
      settings.allowedMcpServers.map((e: { serverCommand: string[] }) => e.serverCommand).sort(),
      Object.values(managed.mcpServers as Record<string, { command: string; args: string[] }>)
        .map((m) => [m.command, ...m.args])
        .sort(),
    );
  });
});
