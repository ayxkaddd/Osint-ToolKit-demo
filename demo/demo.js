// The demo's server, in the browser. Loaded before the toolkit's own scripts: it answers
// their fetch() and EventSource calls with what was recorded from a copy of the toolkit
// (demo/data/*.json, see demo/build.py) and the made-up results in demo/fixtures.py, and
// keeps what a visitor changes (investigations, notes, the graph's view, their lookups) in
// localStorage. Nothing is sent anywhere.
(function () {
    'use strict';

    const C = window.DEMO_CONFIG;
    const BASE = C.base;
    const realFetch = window.fetch.bind(window);
    const STATE_KEY = `osint-demo:${BASE}:${C.built}`;
    const APP_PATHS = new RegExp(
        `"/(${['api', 'static', 'investigations', 'dashboard', 'lookup', 'settings', 'plugins', 'username', 'gitfive', 'ns', 'oi', 'cavalier', 'website', 'email-accounts', 'phone-accounts', 'email-finder', 'share-link', 'oathnet', 'payment', 'whois', 'phone', 'telegram_auth', 'vk', 'dnsrecon', 'ghunt', 'face-search', 'funstat', 'websearch', 'ip', 'notes', 'reports', 'demo'].join('|')})(?=[/"?#])`,
        'g'
    );

    // -----------------------------------------------------------------------
    // Recorded answers
    // -----------------------------------------------------------------------
    const files = {};
    function load(name) {
        if (!files[name]) {
            files[name] = realFetch(`${BASE}/demo/data/${name}.json`)
                .then((r) => r.json())
                .then((answers) => {
                    const byKey = {};
                    for (const [url, answer] of Object.entries(answers)) byKey[canon(url)] = answer;
                    return byKey;
                });
        }
        return files[name];
    }

    // "path?b=2&a=1" and "path?a=1&b=2" are the same question; "noise" doesn't change the demo's answer
    function canon(url) {
        const u = new URL(url, 'http://x');
        const params = [...u.searchParams.entries()].filter(([k]) => k !== 'noise').sort();
        return u.pathname + (params.length ? '?' + JSON.stringify(params) : '');
    }

    const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

    async function recorded(file, path, params) {
        const data = await load(file);
        const query = params ? '?' + new URLSearchParams(params).toString() : '';
        return clone(data[canon(path + query)]);
    }

    // -----------------------------------------------------------------------
    // The visitor's changes
    // -----------------------------------------------------------------------
    let state = null;

    function storage(fn) {
        try {
            return fn(window.localStorage);
        } catch (e) {
            return null;
        }
    }

    async function getState() {
        if (state) return state;
        state = storage((s) => JSON.parse(s.getItem(STATE_KEY) || 'null'));
        if (state) return state;
        const core = await load('core');
        const list = core[canon('/api/investigations/')].body.investigations;
        state = { investigations: {}, current: C.sample, inv: {}, jobs: [], settings: {} };
        for (const info of list) {
            if (info.investigation_id === C.templates || info.investigation_id === C.blank) continue;
            state.investigations[info.investigation_id] = info;
        }
        save();
        return state;
    }

    function save() {
        storage((s) => s.setItem(STATE_KEY, JSON.stringify(state)));
    }

    function invState(id) {
        if (!state.inv[id]) state.inv[id] = { added: {}, removed: [], triage: {}, notes: {}, graph: null, marks: {}, snapshots: {} };
        return state.inv[id];
    }

    window.demoReset = function () {
        storage((s) => {
            for (const key of Object.keys(s)) if (key.startsWith('osint-demo:')) s.removeItem(key);
        });
        location.href = `${BASE}/dashboard`;
    };

    // -----------------------------------------------------------------------
    // Answers
    // -----------------------------------------------------------------------
    function rebase(text) {
        return BASE ? text.replace(APP_PATHS, (m) => `"${BASE}${m.slice(1)}`) : text;
    }

    function json(body, status = 200, headers = {}) {
        return new Response(rebase(JSON.stringify(body)), {
            status,
            headers: { 'Content-Type': 'application/json', ...headers },
        });
    }

    const notInDemo = (what) => json({ detail: `${what} isn't available in the demo` }, 501);
    const notFound = (detail = 'Not found') => json({ detail }, 404);
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    // A stream: one chunk per item, a little apart, as the real lookups come in
    function stream(chunks, type, gap = 60) {
        const encoder = new TextEncoder();
        let cancelled = false;
        const body = new ReadableStream({
            async start(controller) {
                for (const chunk of chunks) {
                    if (cancelled) return;
                    controller.enqueue(encoder.encode(chunk));
                    await wait(typeof gap === 'function' ? gap() : gap);
                }
                controller.close();
            },
            cancel() {
                cancelled = true;
            },
        });
        return new Response(body, { status: 200, headers: { 'Content-Type': type } });
    }
    const sse = (events, gap) => stream(events.map((e) => `data: ${rebase(JSON.stringify(e))}\n\n`), 'text/event-stream', gap);
    const ndjson = (events, gap) => stream(events.map((e) => rebase(JSON.stringify(e)) + '\n'), 'application/x-ndjson', gap);

    function now() {
        const d = new Date();
        const pad = (n, w = 2) => String(n).padStart(w, '0');
        const local = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
        return { iso: `${local}.${pad(d.getMilliseconds(), 3)}000`, id: `${local.replace(/[-:]/g, '').replace('T', '_')}_${pad(d.getMilliseconds(), 3)}${pad(Math.floor(Math.random() * 1000), 3)}` };
    }

    // -----------------------------------------------------------------------
    // Investigations
    // -----------------------------------------------------------------------
    const fileOf = (id) => (id === C.sample ? 'sample' : 'blank');

    // what was recorded for this investigation (a visitor's own ones are the blank one, renamed)
    async function invRecorded(id, path, params) {
        if (id === C.sample) return recorded('sample', `/api/investigations/${id}${path}`, params);
        const answer = await recorded('blank', `/api/investigations/${C.blank}${path}`, params);
        return answer && JSON.parse(JSON.stringify(answer).split(C.blank).join(id));
    }

    async function resultList(id) {
        const own = invState(id);
        const base = id === C.sample ? (await invRecorded(id, '/results')).body.results : [];
        const list = [
            ...Object.values(own.added).map((a) => a.entry),
            ...base.filter((r) => !own.removed.includes(r.result_id)),
        ];
        for (const r of list) if (own.triage[r.result_id] !== undefined) r.triage = own.triage[r.result_id];
        list.sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)));
        return list;
    }

    async function noteList(id) {
        const own = invState(id);
        const base = id === C.sample ? (await invRecorded(id, '/notes')).body.notes : [];
        const byId = {};
        for (const n of base) byId[n.note_id] = n;
        for (const [nid, n] of Object.entries(own.notes)) {
            if (n === null) delete byId[nid];
            else byId[nid] = n;
        }
        return Object.values(byId).sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
    }

    async function info(id) {
        const inv = state.investigations[id];
        if (!inv) return null;
        return { ...inv, results_count: (await resultList(id)).length, notes_count: (await noteList(id)).length };
    }

    function touch(id) {
        if (state.investigations[id]) state.investigations[id].updated_at = now().iso;
    }

    async function investigationsApi(method, rest, query, body) {
        // /api/investigations/...
        if (rest === '/' || rest === '') {
            const list = [];
            for (const id of Object.keys(state.investigations)) list.push(await info(id));
            list.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
            return json({ status: 'success', count: list.length, investigations: list });
        }
        if (rest === '/current') {
            const id = state.current && state.investigations[state.current] ? state.current : null;
            return json({ status: 'success', investigation_id: id, investigation: id ? await info(id) : null });
        }
        if (rest === '/create' && method === 'POST') {
            const name = String(body.get('name') || '').trim();
            if (!name) return json({ detail: 'Name is required' }, 400);
            const id = crypto.randomUUID();
            const t = now().iso;
            state.investigations[id] = {
                investigation_id: id,
                name,
                description: String(body.get('description') || '').trim(),
                has_picture: false,
                picture_version: null,
                created_at: t,
                updated_at: t,
                results_count: 0,
                notes_count: 0,
                status: 'active',
                picture_url: null,
            };
            save();
            return json({ status: 'success', message: 'Investigation created successfully', investigation_id: id, investigation: await info(id) });
        }
        if (rest === '/set' && method === 'POST') {
            const id = String(body.get('investigation_id'));
            if (!state.investigations[id]) return notFound(`Investigation with ID ${id} not found`);
            state.current = id;
            save();
            return json({ status: 'success', message: `Current investigation set to ${id}`, investigation: await info(id) });
        }
        if (rest === '/clear') {
            state.current = null;
            save();
            return json({ status: 'success' });
        }

        if (rest === '/trash') return json((await recorded('core', '/api/investigations/trash')).body);
        if (rest === '/results/legacy') {
            const wanted = query.get('service_name');
            const all = state.current && state.investigations[state.current] ? await resultList(state.current) : [];
            const results = all.filter((r) => !wanted || r.service_name === wanted);
            return json({ status: 'success', count: results.length, results });
        }
        if (rest === '/import') return notInDemo('Importing a case');
        if (rest.startsWith('/trash/')) return notInDemo('Recently deleted');
        const m = rest.match(/^\/([0-9a-f-]{36})(\/.*)?$/);
        if (!m) return notFound();
        const id = m[1];
        const path = m[2] || '';
        if (!state.investigations[id]) return notFound(`Investigation with ID ${id} not found`);
        const own = invState(id);

        if (path === '') {
            if (method === 'DELETE') {
                delete state.investigations[id];
                delete state.inv[id];
                if (state.current === id) state.current = null;
                save();
                return json({ status: 'success', message: `Investigation ${id} deleted successfully` });
            }
            if (method === 'PUT') {
                const inv = state.investigations[id];
                for (const key of ['name', 'description', 'status']) {
                    const value = body.get(key);
                    if (value !== null && value !== undefined) inv[key] = String(value);
                }
                touch(id);
                save();
                return json({ status: 'success', message: 'Investigation updated successfully', investigation: await info(id) });
            }
            return json({ status: 'success', investigation: await info(id), results: await resultList(id) });
        }
        if (path === '/info') return json({ status: 'success', investigation: await info(id) });
        if (path === '/picture') return notFound('No picture');
        if (path === '/results') {
            const results = await resultList(id);
            return json({ status: 'success', investigation_id: id, results_count: results.length, results });
        }
        if (path === '/results/bulk' && method === 'POST') {
            const ids = body.result_ids || [];
            if (body.action === 'delete') {
                for (const rid of ids) removeResult(own, rid);
            } else if (body.action === 'move') {
                return notInDemo('Moving results between investigations');
            } else {
                for (const rid of ids) own.triage[rid] = body.status || null;
            }
            touch(id);
            save();
            const triage = Object.fromEntries(ids.map((rid) => [rid, own.triage[rid] ?? null]));
            return json({ status: 'success', done: ids, ...(body.action === 'delete' || body.action === 'move' ? {} : { triage }) });
        }
        let r = path.match(/^\/results\/([\w-]+)(\/.*)?$/);
        if (r) {
            const rid = r[1];
            const sub = r[2] || '';
            const added = own.added[rid];
            const removed = own.removed.includes(rid);
            if (sub === '' && method === 'DELETE') {
                removeResult(own, rid);
                touch(id);
                save();
                return json({ status: 'success' });
            }
            if (sub === '/triage' && method === 'PATCH') {
                own.triage[rid] = body.status ?? null;
                save();
                return json({ status: 'success', triage: own.triage[rid] });
            }
            if (sub === '/identifiers' && method === 'POST') return notInDemo('Adding identifiers by hand');
            if (sub === '/custody') {
                const answer = added || removed ? null : await invRecorded(id, `/results/${rid}/custody`);
                return answer ? json(answer.body, answer.status) : notFound();
            }
            if (sub === '/changes') return json({ status: 'success', changes: null });
            if (sub === '/references') {
                if (added || removed || id !== C.sample) return json({ status: 'success', notes: [] });
                return json((await invRecorded(id, `/results/${rid}/references`)).body);
            }
            if (sub === '/entities') {
                if (added) return json({ entities: added.entities });
                const answer = removed ? null : await invRecorded(id, `/results/${rid}/entities`);
                return answer ? json(answer.body, answer.status) : json({ entities: [] });
            }
            if (sub === '') {
                if (added) return json({ status: 'success', result: { ...added.record, triage: own.triage[rid] ?? added.record.triage } });
                const answer = removed ? null : await invRecorded(id, `/results/${rid}`);
                if (!answer) return notFound('Result not found');
                if (own.triage[rid] !== undefined) answer.body.result.triage = own.triage[rid];
                return json(answer.body, answer.status);
            }
        }
        if (path === '/entities') {
            if (method === 'PATCH') {
                own.marks[body.key] = { status: body.status ?? null, note: body.note ?? null };
                save();
                return json({ status: 'success' });
            }
            return json(await entities(id, query));
        }
        if (path === '/entities/lookups') return json({ lookups: [] });
        if (path === '/events') {
            const answer = await invRecorded(id, '/events');
            const events = (answer.body.events || []).filter((e) => !own.removed.includes(e.result_id));
            return json({ ...answer.body, events });
        }
        if (path === '/notes') {
            if (method === 'POST') {
                const nid = crypto.randomUUID();
                const t = now().iso;
                own.notes[nid] = {
                    note_id: nid,
                    investigation_id: id,
                    title: body.title || 'Untitled',
                    content: body.content || '',
                    note_type: body.note_type || 'manual',
                    related_result_id: body.related_result_id || null,
                    tags: body.tags || [],
                    created_at: t,
                    updated_at: t,
                };
                touch(id);
                save();
                return json({ status: 'success', message: 'Note created successfully', note_id: nid }, 201);
            }
            const notes = await noteList(id);
            return json({ status: 'success', investigation_id: id, notes_count: notes.length, notes });
        }
        r = path.match(/^\/notes\/([0-9a-f-]{36})$/);
        if (r) {
            const nid = r[1];
            const note = (await noteList(id)).find((n) => n.note_id === nid);
            if (!note) return notFound(`Note with ID ${nid} not found`);
            if (method === 'DELETE') {
                own.notes[nid] = null;
                touch(id);
                save();
                return json({ status: 'success', message: `Note ${nid} deleted successfully` });
            }
            if (method === 'PUT') {
                own.notes[nid] = { ...note, ...pick(body, ['title', 'content', 'tags']), updated_at: now().iso };
                touch(id);
                save();
                return json({ status: 'success', message: 'Note updated successfully' });
            }
            return json({ status: 'success', note });
        }
        if (path === '/snapshots' && method === 'POST') {
            const rid = body.result_id;
            const answer = await investigationsApi('GET', `/${id}/results/${rid}`, new URLSearchParams(), {});
            if (!answer.ok) return notFound('Result not found');
            const record = (await answer.json()).result;
            const entry = (await resultList(id)).find((e) => e.result_id === rid) || {};
            const sid = crypto.randomUUID().replace(/-/g, '');
            const meta = {
                snapshot_id: sid,
                result_id: rid,
                service_name: record.service_name,
                method_name: record.method_name,
                parameters: record.parameters,
                target: entry.target ?? null,
                summary: entry.summary ?? '',
                timestamp: record.timestamp,
                created_at: now().iso,
            };
            own.snapshots[sid] = { ...meta, record };
            save();
            return json({ status: 'success', snapshot: meta }, 201);
        }
        r = path.match(/^\/snapshots\/([0-9a-f]{32})$/);
        if (r) {
            const snapshot = own.snapshots[r[1]];
            return snapshot ? json({ status: 'success', snapshot }) : notFound('Snapshot not found');
        }
        // the case's tabs: recorded, as the graph is
        if (method === 'GET' && ['/overview', '/table', '/places', '/people', '/watches', '/captures', '/last', '/custody'].includes(path)) {
            if (query.get('format') === 'csv') return notInDemo('CSV export');
            const answer = await invRecorded(id, path);
            return answer ? json(answer.body, answer.status) : notFound();
        }
        if (path === '/capture') return notInDemo('Saving a page as proof');
        if (path.startsWith('/watches')) return notInDemo('Watching');
        if (path.startsWith('/people')) return notInDemo('Saying who is who');
        if (path === '/custody/check') return notInDemo('Checking the originals');
        if (path === '/note-images' || path === '/manual') return notInDemo('Uploading files');
        if (path.startsWith('/graph')) return graphApi(id, method, path, query, body);
        if (path === '/export') return notInDemo('Export');
        return notFound();
    }

    function removeResult(own, rid) {
        if (own.added[rid]) delete own.added[rid];
        else if (!own.removed.includes(rid)) own.removed.push(rid);
    }

    function pick(obj, keys) {
        const out = {};
        for (const k of keys) if (obj[k] !== undefined && obj[k] !== null) out[k] = obj[k];
        return out;
    }

    // The case's identifiers: what was recorded, with the visitor's lookups and marks on top
    async function entities(id, query) {
        const own = invState(id);
        const answer = (await invRecorded(id, '/entities')).body;
        const byKey = {};
        for (const e of answer.entities || []) {
            e.sources = (e.sources || []).filter((s) => !own.removed.includes(s.result_id));
            if (e.sources.length || e.searched?.length) byKey[e.key] = e;
        }
        for (const added of Object.values(own.added)) {
            for (const e of added.entities) {
                const known = byKey[e.key];
                if (known) {
                    known.sources = [...(known.sources || []), ...(e.sources || [])];
                    known.found_count = known.sources.length;
                } else byKey[e.key] = clone(e);
            }
        }
        for (const [key, mark] of Object.entries(own.marks)) if (byKey[key]) Object.assign(byKey[key], mark);
        let list = Object.values(byKey);
        const type = query.get('type');
        if (type) list = list.filter((e) => e.type === type);
        const q = (query.get('q') || '').toLowerCase();
        if (q) list = list.filter((e) => `${e.value} ${e.display}`.toLowerCase().includes(q));
        const counts = {};
        for (const e of Object.values(byKey)) counts[e.type] = (counts[e.type] || 0) + 1;
        const labels = Object.fromEntries((answer.types || []).map((t) => [t.type, t.label]));
        const limit = Number(query.get('limit')) || list.length;
        return {
            ...answer,
            total: list.length,
            types: Object.entries(counts).map(([t, count]) => ({ type: t, label: labels[t] || LABELS[t] || t, count })),
            entities: list.slice(0, limit),
        };
    }

    // -----------------------------------------------------------------------
    // The graph: recorded for the sample, the blank one's for a visitor's own investigation
    // -----------------------------------------------------------------------
    async function graphApi(id, method, path, query, body) {
        const own = invState(id);
        if (path === '/graph/state') {
            if (method === 'PUT') {
                own.graph = body;
                save();
                return json({ status: 'success', updated_at: now().iso });
            }
            return json(own.graph || (await invRecorded(id, '/graph/state')).body);
        }
        if (path === '/graph/image') return method === 'PUT' ? json({ status: 'success' }) : notFound('No picture');
        if (path === '/graph') {
            const answer = (await invRecorded(id, '/graph')).body;
            if (own.graph) answer.state = own.graph;
            return json(answer);
        }
        if (path === '/graph/search') return json(await graphSearch(id, query.get('q') || ''));
        if (path === '/graph/export') return notInDemo('Export');
        const params = {};
        for (const [k, v] of query.entries()) if (k !== 'noise') params[k] = v;
        const answer = await invRecorded(id, path, Object.keys(params).length ? params : null);
        if (!answer) return notFound('Not in the graph');
        return json(answer.body, answer.status);
    }

    // What the server's search does, over every node recorded for the case
    async function graphSearch(id, q) {
        const needle = q.trim().toLowerCase();
        if (needle.length < 2 || id !== C.sample) return { matches: [], total: 0 };
        const data = await load('sample');
        const nodes = {};
        for (const [key, answer] of Object.entries(data)) {
            if (!key.includes('/graph') || !answer.body || typeof answer.body !== 'object') continue;
            for (const n of answer.body.nodes || []) if (n.id && !n.id.startsWith('more:') && !n.id.startsWith('g:')) nodes[n.id] = n;
        }
        const matches = [];
        for (const n of Object.values(nodes)) {
            const text = [n.value, n.display, n.label, n.title, n.subtitle].filter(Boolean).join(' ').toLowerCase();
            if (!text.includes(needle)) continue;
            const reveal = data[canon(`/api/investigations/${id}/graph/reveal?node=${encodeURIComponent(n.id)}`)];
            matches.push({ ...n, steps: reveal?.body?.steps || [] });
        }
        return { matches: matches.slice(0, 30), total: matches.length };
    }

    // -----------------------------------------------------------------------
    // Lookups: a template result with the placeholders replaced by what was typed
    // -----------------------------------------------------------------------
    const TEMPLATE = {
        name: 'Zqdemo Namezq',
        first: 'Zqdemo',
        last: 'Namezq',
        alt: 'zqdemouserzq_alt',
        user: 'zqdemouserzq',
        email: 'zqdemomailzq@zqdemodomainzq.example',
        local: 'zqdemomailzq',
        mail_domain: 'zqdemodomainzq.example',
        site: 'zqdemositezq.example',
        phone_intl: '+1 202-555-0199',
        phone_national: '(202) 555-0199',
        phone: '+12025550199',
        phone_digits: '12025550199',
        phone_short: '2025550199',
        ip: '104.21.199.99',
        tg_id: '7999999999',
        vk: 'zqdemovkzq',
        share: 'https://vm.tiktok.com/ZGzqdemozq1/',
        acct: 'acct_1ZQDEMOACCTZQ000',
        gaia: '109999999999999999999',
    };
    const PERSONA = {
        name: 'Jordan Example',
        first: 'Jordan',
        last: 'Example',
        user: 'jexample_demo',
        email: 'jordan.example@mail.example',
        site: 'jexample.example',
        phone: '+12025550147',
        ip: '104.21.48.112',
        tg_id: '6123456789',
        vk: 'id781234567',
        share: 'https://vm.tiktok.com/ZGdemoJord1/',
        acct: 'acct_1JEXAMPLEDEMO00',
        gaia: '104829365718294652031',
    };
    const STRIPE_TEMPLATE = /https:\/\/checkout\.stripe\.com\/c\/pay\/cs_live_zqdemolinkzq#[A-Za-z0-9+/=]*/g;

    function values(type, input) {
        const v = { ...PERSONA };
        const value = String(input).trim();
        const set = (u) => {
            v.user = u;
            v.alt = `${u}_old`;
        };
        set(v.user);
        if (type === 'username' || type === 'telegram_username') set(value.replace(/^@/, ''));
        if (type === 'email') {
            v.email = value;
            const [local, domain] = value.split('@');
            v.local = local;
            v.mail_domain = domain;
            set(local.replace(/[^\w.]/g, '').slice(0, 30) || v.user);
        }
        if (type === 'domain') {
            v.site = value.toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
            v.email = `contact@${v.site}`;
        }
        if (type === 'phone') v.phone = value.replace(/[^\d+]/g, '');
        if (type === 'ip') v.ip = value;
        if (type === 'name') {
            v.name = value;
            [v.first, v.last = ''] = value.split(/\s+/, 2);
        }
        if (type === 'telegram_id') v.tg_id = value;
        if (type === 'vk') v.vk = value.replace(/^https?:\/\/(m\.)?vk\.com\//, '');
        if (type === 'payment_link') v.link = value;
        if (type === 'share_link') v.share = value;
        v.local ??= v.email.split('@')[0];
        v.mail_domain ??= v.email.split('@')[1];
        const digits = v.phone.replace(/\D/g, '');
        return [
            ...Object.entries(TEMPLATE).map(([k, sentinel]) => {
                if (k === 'phone_intl' || k === 'phone_national') return [sentinel, v.phone];
                if (k === 'phone_digits') return [sentinel, digits];
                if (k === 'phone_short') return [sentinel, digits.slice(1)];
                return [sentinel, String(v[k] ?? '')];
            }),
        ].sort((a, b) => b[0].length - a[0].length);
    }

    function substitute(data, type, input) {
        let text = JSON.stringify(data);
        if (type === 'payment_link') text = text.replace(STRIPE_TEMPLATE, JSON.stringify(String(input)).slice(1, -1));
        for (const [sentinel, value] of values(type, input)) {
            text = text.split(sentinel).join(JSON.stringify(value).slice(1, -1));
        }
        text = text.split(C.templates).join('__INVESTIGATION__');
        return JSON.parse(text);
    }

    // key: "<module>:<input type>" (demo/seed.py)
    async function lookup(key, type, input, opts = {}) {
        const rid = C.templateResults[key] || C.templateResults[`${key.split(':')[0]}:${type}`];
        if (!rid) return null;
        madeUp(input);
        const t = await load('templates');
        const path = `/api/investigations/${C.templates}/results`;
        const record = t[canon(`${path}/${rid}`)].body.result;
        const entry = t[canon(path)].body.results.find((r) => r.result_id === rid);
        const ents = t[canon(`${path}/${rid}/entities`)].body.entities || [];
        const made = substitute({ record, entry, ents }, type, input);
        if (key === 'phone_info:phone') phoneCountry(made.record.result);
        await wait(opts.delay ?? 500 + Math.random() * 700);
        const result = made.record.result;
        let savedId = null;
        await getState();
        const inv = state.current && state.investigations[state.current] ? state.current : null;
        if (inv && opts.save !== false) {
            const stamp = now();
            savedId = stamp.id;
            const own = invState(inv);
            const fix = (o) => JSON.parse(JSON.stringify(o).split('__INVESTIGATION__').join(inv).split(rid).join(savedId));
            const rec = fix({ ...made.record, result_id: savedId, timestamp: stamp.iso, created_at: stamp.iso.slice(0, 19).replace('T', ' ') });
            const ent = fix({ ...made.entry, result_id: savedId, timestamp: stamp.iso, triage: null });
            const ents2 = fix(made.ents).map((e) => ({
                ...e,
                sources: (e.sources || []).filter((s) => s.result_id === savedId),
                first_seen: stamp.iso,
                last_seen: stamp.iso,
            }));
            own.added[savedId] = { record: rec, entry: ent, entities: ents2 };
            touch(inv);
            save();
        }
        return { result, resultId: savedId, summary: made.entry.summary };
    }

    // The template is a US number: the country, region and time zone follow the calling code typed
    const CALLING = [
        ['380', 'UA', 'Ukraine', 'Europe/Kyiv'],
        ['375', 'BY', 'Belarus', 'Europe/Minsk'],
        ['44', 'GB', 'United Kingdom', 'Europe/London'],
        ['49', 'DE', 'Germany', 'Europe/Berlin'],
        ['33', 'FR', 'France', 'Europe/Paris'],
        ['39', 'IT', 'Italy', 'Europe/Rome'],
        ['34', 'ES', 'Spain', 'Europe/Madrid'],
        ['31', 'NL', 'Netherlands', 'Europe/Amsterdam'],
        ['48', 'PL', 'Poland', 'Europe/Warsaw'],
        ['90', 'TR', 'Turkey', 'Europe/Istanbul'],
        ['91', 'IN', 'India', 'Asia/Kolkata'],
        ['86', 'CN', 'China', 'Asia/Shanghai'],
        ['81', 'JP', 'Japan', 'Asia/Tokyo'],
        ['55', 'BR', 'Brazil', 'America/Sao_Paulo'],
        ['61', 'AU', 'Australia', 'Australia/Sydney'],
        ['7', 'RU', 'Russia', 'Europe/Moscow'],
        ['1', 'US', 'United States', 'America/New_York'],
    ];
    function phoneCountry(info) {
        const digits = String(info.e164 || '').replace(/\D/g, '');
        const match = CALLING.find(([code]) => digits.startsWith(code));
        if (!match || match[0] === '1') return;
        const [code, region, country, zone] = match;
        Object.assign(info, { country_code: Number(code), region, location: country, timezones: [zone] });
        info.note = 'Made up for the demo: a real lookup reads the number with Google\'s libphonenumber.';
    }

    const savedHeader = (found) => (found.resultId ? { 'X-Investigation-Result-ID': found.resultId } : {});

    async function lookupJson(key, type, input, opts) {
        const found = await lookup(key, type, input, opts);
        if (!found) return notInDemo('This lookup');
        return json(found.result, 200, savedHeader(found));
    }

    // -----------------------------------------------------------------------
    // What a typed value is (the search box), like services/entities.detect
    // -----------------------------------------------------------------------
    const LABELS = {
        email: 'Email',
        phone: 'Phone',
        username: 'Username',
        domain: 'Domain',
        ip: 'IP address',
        url: 'URL',
        telegram_id: 'Telegram ID',
        telegram_username: 'Telegram @username',
        vk: 'VK profile',
        gaia_id: 'Gaia ID',
        bssid: 'Wi-Fi BSSID',
        name: 'Name',
        payment_link: 'Payment link',
        share_link: 'Share link',
        site_id: 'Site owner ID',
        text: 'Free text',
    };

    function detectTypes(q) {
        const v = q.trim();
        if (!v) return [];
        if (/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(v)) return [['email', v.toLowerCase()]];
        if (/^(https?:\/\/)?(checkout\.stripe\.com|buy\.stripe\.com|donate\.stripe\.com|book\.stripe\.com|pay\.sumup\.com|revolut\.me|pots\.lydia\.me)\//i.test(v))
            return [['payment_link', v.startsWith('http') ? v : `https://${v}`]];
        if (/^(https?:\/\/)?(vm|vt)\.tiktok\.com\/\w+/i.test(v)) return [['share_link', v.startsWith('http') ? v : `https://${v}`]];
        if (/^(https?:\/\/)?(m\.)?vk\.com\/[\w.]+$/i.test(v)) return [['vk', v.replace(/^(https?:\/\/)?(m\.)?vk\.com\//i, '')]];
        if (/^(\d{1,3}\.){3}\d{1,3}$/.test(v)) return [['ip', v]];
        if (/^([0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i.test(v)) return [['bssid', v.toLowerCase()]];
        if (/^(acct_[A-Za-z0-9]{16}|UA-\d{4,10}|G-[A-Z0-9]{6,12}|GTM-[A-Z0-9]{4,9})$/.test(v)) return [['site_id', v]];
        if (/^\+[\d\s().-]{7,20}$/.test(v)) return [['phone', '+' + v.replace(/\D/g, '')]];
        if (/^\d{21}$/.test(v)) return [['gaia_id', v]];
        if (/^\d{5,12}$/.test(v)) return [['telegram_id', v]];
        if (/^https?:\/\//i.test(v)) {
            try {
                const host = new URL(v).hostname;
                return [['url', v], ['domain', host.replace(/^www\./, '')]];
            } catch (e) {
                return [['text', v]];
            }
        }
        if (/^@[A-Za-z]\w{3,31}$/.test(v)) return [['telegram_username', v.slice(1)], ['username', v.slice(1)]];
        if (/^([a-z0-9-]+\.)+[a-z]{2,}$/i.test(v)) return [['domain', v.toLowerCase()], ['username', v]];
        if (/^\p{Lu}[\p{L}'-]+(\s+\p{Lu}[\p{L}'-]+){1,3}$/u.test(v)) return [['name', v]];
        if (/^[\w.-]{2,40}$/.test(v)) return [['username', v]];
        return [['text', v]];
    }

    async function modules() {
        const core = await load('core');
        const list = clone(core[canon('/api/modules')].body.modules);
        // every module is ready in the demo: nothing is really looked up
        for (const m of list) Object.assign(m, { ready: true, problems: [], setup: [], optional_missing: [] });
        return list;
    }

    async function detect(q) {
        await getState();
        const list = await modules();
        const candidates = detectTypes(q).map(([type, value]) => ({
            type,
            label: LABELS[type] || type,
            value,
            display: value,
            key: `${type}:${value.toLowerCase()}`,
            modules: list.filter((m) => (m.accepts || []).includes(type)).map((m) => ({ ...m, previous: [] })),
        }));
        return { query: q, investigation_id: state.current, candidates, suggestions: [] };
    }

    // -----------------------------------------------------------------------
    // Streams rebuilt from a saved result
    // -----------------------------------------------------------------------
    function usernameEvents(result) {
        const total = result.stats?.total || 700;
        const ev = (event_type, data) => ({ event_type, data, timestamp: new Date().toISOString() });
        const events = [ev('search_started', { username: result.username, total_sites: total, extract_profile: true })];
        let checked = 0;
        let found = 0;
        const progress = () => ({ checked, total, found, not_found: checked - found, errors: 0, percentage: Math.round((checked / total) * 10000) / 100 });
        const roots = (result.results || []).filter((r) => r.searched === result.username);
        const rest = (result.results || []).filter((r) => r.searched !== result.username);
        const step = Math.max(1, Math.floor(total / (roots.length + 1)));
        const site = (r) => {
            checked = Math.min(total, checked + step);
            found += 1;
            events.push(ev('site_checking', { site_name: r.site_name }));
            const { clues, ...plain } = r;
            events.push(ev('site_result', { ...plain, clues: [], progress: progress() }));
            if (r.profile_data || clues) events.push(ev('profile_extracted', { site_name: r.site_name, url: r.url, searched: r.searched, profile_data: r.profile_data, clues: clues || [] }));
            for (const clue of clues || []) {
                events.push(ev('clue_found', { searched: r.searched, site_name: r.site_name, url: r.url, clue, action: clue.action, reason: clue.reason }));
            }
        };
        roots.forEach(site);
        for (const m of result.mailboxes || []) events.push(ev('mailbox_result', m));
        if (result.mailboxes) events.push(ev('mailbox_completed', { found: result.mailboxes.length }));
        for (const f of result.followed || []) {
            events.push(ev('username_started', { username: f.username, depth: f.depth, via: f.via, total_sites: total }));
            rest.filter((r) => r.searched === f.username).forEach(site);
            events.push(ev('username_completed', { username: f.username, found: f.found, checked: f.checked }));
        }
        events.push(
            ev('search_completed', {
                username: result.username,
                total_found: (result.results || []).length,
                total_not_found: total - (result.results || []).length,
                total_errors: 0,
                total_checked: result.stats?.checked || total,
                search_time_seconds: result.stats?.duration || 30,
                ...(result.mailboxes ? { mailboxes_found: result.mailboxes.length } : {}),
                ...(result.followed?.length ? { followed: result.followed } : {}),
                success_rate: 3.4,
            })
        );
        return events;
    }

    // Email and Phone accounts: every site's answer, a few at a time
    function accountEvents(result, subject) {
        const answers = [
            ...result.accounts,
            ...Object.entries(result.checks).flatMap(([status, list]) => list.map((c) => ({ ...c, status }))),
        ];
        for (let i = answers.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [answers[i], answers[j]] = [answers[j], answers[i]];
        }
        const count = (status) => answers.filter((a) => a.status === status).length;
        return [
            { event_type: 'started', data: { [subject]: result[subject], checks: answers.map((a) => a.id), breaches: !!result.breaches } },
            ...answers.map((data) => ({ event_type: 'site_result', data })),
            ...(result.breaches ? [{ event_type: 'breaches', data: result.breaches }] : []),
            {
                event_type: 'completed',
                data: { registered: count('registered'), not_registered: count('not_registered'), error: count('error'), skipped: 0, duration: 6.2 },
            },
        ];
    }
    async function accounts(module, subject, value, retry) {
        const found = await lookup(`${module}:${subject}`, subject, value, { delay: 200, save: !retry.length });
        const events = accountEvents(found.result, subject);
        if (retry.length) {
            const again = events.filter((e) => e.event_type === 'site_result' && retry.includes(e.data.id));
            return sse([events[0], ...again, events.at(-1)], 300);
        }
        // about 6 seconds, however many sites there are: a timer can't fire 1,400 times in that
        const chunks = [];
        const size = Math.ceil(events.length / 90);
        for (let i = 0; i < events.length; i += size)
            chunks.push(events.slice(i, i + size).map((e) => `data: ${rebase(JSON.stringify(e))}\n\n`).join(''));
        return stream(chunks, 'text/event-stream', 65);
    }

    function oiEvents(result, sandbox) {
        return [
            { event: 'started', type: result.type, query: result.query, premium: false, premium_modules_only: false, sandbox: !!sandbox },
            ...(result.modules || []).map((card) => ({ event: 'module', module: card.slug || card.module, cards: [card] })),
            { event: 'done', modules: (result.modules || []).length, completed: true },
        ];
    }

    function pluginEvents(result) {
        return [
            { event: 'started', plugin: result.plugin, name: result.name, value: result.value, type: result.type },
            ...(result.items || []).map((item) => ({ event: 'item', item })),
            { event: 'done', completed: true, note: result.note || null, raw: result.raw ?? null },
        ];
    }

    function vkEvents(result) {
        return [
            ...(result.entries || []).map((entry) => ({ event: 'entry', entry })),
            ...(result.photos?.length ? [{ event: 'photos', photos: result.photos }] : []),
            { event: 'done', complete: true },
        ];
    }

    // -----------------------------------------------------------------------
    // Background lookups (the jobs tray)
    // -----------------------------------------------------------------------
    const JOB_KEYS = {
        username: 'username:username',
        gitfive: 'gitfive:username',
        ghunt: 'ghunt:email',
        oi: 'oi',
        cavalier: 'cavalier',
        funstat: 'funstat:telegram_username',
        vk_profile: 'vk_profile:vk',
        whois_history: 'whois_history:domain',
        dns_recon: 'dns_recon:domain',
        website: 'website:domain',
        email_accounts: 'email_accounts:email',
        phone_accounts: 'phone_accounts:phone',
        share_link: 'share_link:share_link',
        payment_link: 'payment_link:payment_link',
        ip_info: 'ip_info:ip',
        phone_info: 'phone_info:phone',
        hlr: 'hlr:phone',
        web_search: 'web_search',
    };

    async function startJob(body) {
        await getState();
        if (!state.current) return json({ detail: 'Select or create an investigation first - results are saved there' }, 409);
        const list = await modules();
        const module = list.find((m) => m.id === body.module);
        if (!module) return notFound('Unknown module');
        const job = {
            id: crypto.randomUUID().replace(/-/g, '').slice(0, 12),
            module_id: module.id,
            module_name: module.name,
            entity_type: body.type,
            value: body.value,
            investigation_id: state.current,
            parent_result_id: body.parent_result_id || null,
            status: 'running',
            progress: {},
            summary: null,
            result_id: null,
            error: null,
            module_page: module.page,
            created_at: now().iso,
            started_at: now().iso,
            finished_at: null,
            finish_at: Date.now() + 2500 + Math.random() * 3000,
        };
        state.jobs.unshift(job);
        madeUp(body.value);
        save();
        return json({ job });
    }

    async function listJobs() {
        await getState();
        for (const job of state.jobs) {
            if (job.status !== 'running' || Date.now() < job.finish_at) continue;
            const key = JOB_KEYS[job.module_id] || `${job.module_id}:${job.entity_type}`;
            const isPlugin = !JOB_KEYS[job.module_id];
            const current = state.current;
            state.current = job.investigation_id;
            const found = await lookup(isPlugin ? `${job.module_id}:${job.entity_type}` : key, job.entity_type, job.value, { delay: 0 });
            state.current = current;
            if (found) Object.assign(job, { status: 'done', result_id: found.resultId, summary: found.summary, finished_at: now().iso });
            else Object.assign(job, { status: 'failed', error: "This lookup isn't in the demo", finished_at: now().iso });
        }
        save();
        return json({ jobs: state.jobs.slice(0, 30).map(({ finish_at, ...job }) => job) });
    }

    // -----------------------------------------------------------------------
    // The router
    // -----------------------------------------------------------------------
    async function readBody(input, init) {
        let body = init?.body ?? null;
        if (body === null && input instanceof Request) {
            const type = input.headers.get('content-type') || '';
            body = type.includes('form') ? await input.formData() : await input.text();
        }
        if (body instanceof FormData) return body;
        if (body instanceof URLSearchParams) return body;
        if (typeof body === 'string' && body) {
            try {
                return JSON.parse(body);
            } catch (e) {
                return new URLSearchParams(body);
            }
        }
        if (body instanceof Blob) return notInDemoBody;
        return {};
    }
    const notInDemoBody = { __file: true };
    const formGet = (body) => ({ get: (k) => (typeof body.get === 'function' ? body.get(k) : body[k]) });

    async function route(method, path, query, body) {
        await getState();
        const q = (k) => query.get(k) || '';

        // investigations and notes
        if (path.startsWith('/api/investigations')) {
            const rest = path.slice('/api/investigations'.length);
            const form = rest === '/create' || rest === '/set' || (method === 'PUT' && /^\/[0-9a-f-]{36}$/.test(rest));
            return investigationsApi(method, rest, query, form ? formGet(body) : body);
        }

        // the app
        if (path === '/api/modules') return json({ modules: await modules() });
        if (path === '/api/modules/balances')
            return json({ balances: { oi: '84 credits', funstat: '312 credits', web_search: '96 searches left' } });
        if (path === '/api/lookup/detect') return json(await detect(q('q')));
        if (path === '/api/jobs' && method === 'POST') return startJob(body);
        if (path === '/api/jobs') return listJobs();
        if (path.startsWith('/api/jobs/') && method === 'DELETE') {
            const job = state.jobs.find((j) => j.id === path.split('/').pop());
            if (job && job.status === 'running') Object.assign(job, { status: 'cancelled', finished_at: now().iso });
            save();
            return json({ status: 'cancelling' });
        }
        if (path === '/api/entities/elsewhere') return json({ elsewhere: {} });
        if (path === '/api/updates/check') return json(null);
        if (path === '/auth/tg/status') return json({ authorized: true, configured: true });
        if (path.startsWith('/auth/tg/')) return notInDemo('Connecting Telegram');
        if (path === '/logout') return json({ success: true });
        if (path === '/login') return json({ success: true });
        if (path === '/api/settings/update') return json({ detail: 'Settings are not saved in the demo' }, 400);
        if (path === '/api/proxies' && method === 'POST') return json({ detail: 'Settings are not saved in the demo' }, 400);
        if (path === '/api/proxies/refresh') return notInDemo('Checking proxies');
        if (path.startsWith('/setup')) return notInDemo('Setup');
        if (path === '/api/username/mailboxes/google-permission') return json({ status: 'success' });
        if (path === '/api/sharetrace/enrich_links') return json({ results: [] });
        if (path === '/api/oi/credits') return json({ credits: 84 });

        // plugins
        let m = path.match(/^\/api\/plugins\/([\w-]+)\/(run|test)$/);
        if (m) {
            const found = await lookup(`${m[1]}:${body.type}`, body.type, body.value, { save: m[2] === 'run', delay: 300 });
            if (!found) return notInDemo('This lookup');
            return ndjson(pluginEvents(found.result), 180);
        }
        if (path.startsWith('/api/plugins/builder') || path === '/api/plugins/reload' || method === 'DELETE' && path.startsWith('/api/plugins/'))
            return notInDemo('Changing plugins');
        if (/^\/api\/plugins\/[\w-]+\/trust$/.test(path)) return notInDemo('Changing plugins');

        // module lookups
        if (path === '/api/username/search/stream') {
            const found = await lookup('username:username', 'username', q('username'), { delay: 200 });
            return sse(usernameEvents(found.result), () => 40 + Math.random() * 120);
        }
        if (path === '/api/email-accounts/stream') return accounts('email_accounts', 'email', q('email'), query.getAll('checks'));
        if (path === '/api/phone-accounts/stream') return accounts('phone_accounts', 'phone', q('phone'), query.getAll('checks'));
        if (path === '/api/share-link/lookup') {
            const link = method === 'GET' ? q('link') : (body.links || [])[0];
            return /tiktok\.com/.test(link || '') ? lookupJson('share_link:share_link', 'share_link', link) : json({ detail: 'The demo reads only TikTok links' }, 422);
        }
        if (path === '/api/share-link/find') return json({ links: [] });
        if (path.startsWith('/api/share-link/for-result/')) return json({ results: [] });
        if (path === '/api/search') return json({ query: q('q'), cases: [], identifiers: [], results: [], notes: [] });
        if (path === '/api/oi/icons') return json({ icons: {} });
        if (path === '/api/username/bulk-search') return notInDemo('Bulk search');
        if (path === '/api/gitfive/query') return lookupJson('gitfive:username', 'username', q('username'));
        if (path === '/api/ghunt/email') return lookupJson('ghunt:email', 'email', q('email'), { delay: 1500 });
        if (path.startsWith('/api/ghunt/')) return notInDemo('This GHunt lookup');
        if (path === '/api/oi/query') return lookupJson(`oi:${q('type')}`, q('type'), q('query'));
        if (path === '/api/oi/stream' || path === '/api/oi/sandbox/stream') {
            const sandbox = path.includes('sandbox');
            const found = await lookup(`oi:${q('type')}`, q('type'), q('query'), { save: !sandbox, delay: 200 });
            if (!found) return sse([{ event: 'error', detail: "This kind of lookup isn't in the demo" }, { event: 'done', modules: 0, completed: false }]);
            return sse(oiEvents(found.result, sandbox), () => 150 + Math.random() * 300);
        }
        if (path === '/api/cavalier/search') {
            const type = q('query').includes('@') ? 'email' : 'username';
            return lookupJson(`cavalier:${type}`, type, q('query'));
        }
        if (path === '/api/phone/info') return lookupJson('phone_info:phone', 'phone', q('phone'), { delay: 150 });
        if (path === '/api/hlr/lookup') return lookupJson('hlr:phone', 'phone', String(body.phones || '').split(/[,\s]+/)[0]);
        if (path === '/api/ip/lookup') return lookupJson('ip_info:ip', 'ip', q('ip'));
        if (path === '/api/domain/history/preview') return json({ domain: q('domain'), records_count: 3 });
        if (path === '/api/domain/history') return lookupJson('whois_history:domain', 'domain', q('domain'));
        if (path === '/api/domain/whois') return notInDemo('This lookup');
        if (path === '/api/recon/' || path === '/api/recon') return lookupJson('dns_recon:domain', 'domain', body.domain, { delay: 2500 });
        if (path === '/api/recon/health') return json({ status: 'ok' });
        if (path === '/api/website/contacts') return lookupJson('website:domain', 'domain', q('domain'), { delay: 2000 });
        if (path === '/api/payment/link') return lookupJson('payment_link:payment_link', 'payment_link', q('link'));
        if (path === '/api/ns/search') return lookupJson('ns:ns', 'domain', '', { delay: 900 });
        if (path === '/api/ns/fingerprint' || path === '/api/ns/whois-analysis') return nsAnalysis(path, body);
        if (path === '/api/telegram/search/stream') {
            const found = await lookup('vk_profile:vk', 'vk', q('user_id'), { delay: 400 });
            return sse(vkEvents(found.result), 500);
        }
        if (path === '/web/search') {
            const kind = { full_name: 'name', email: 'email', username: 'username', phone: 'phone' }[body.input_type] || 'name';
            return lookupJson(`web_search:${kind}`, kind, body.value, { delay: 1500 });
        }
        if (path === '/web/health') return json({ status: 'ok', configured: true });
        if (path === '/web/dorks/preview') return notInDemo('Previewing dorks');
        if (path === '/web/search/custom') return notInDemo('Custom dorks');
        if (path.startsWith('/funstat/')) return funstat(path, query);
        if (path.startsWith('/api/face-search')) return notInDemo('Face search');

        // the rest was recorded as it is
        const core = await load('core');
        const params = Object.fromEntries(query.entries());
        const answer = core[canon(path + (query.toString() ? '?' + new URLSearchParams(params) : ''))];
        if (answer && method === 'GET') return json(answer.body, answer.status);
        if (method !== 'GET') return notInDemo('This');
        return notFound();
    }

    async function funstat(path, query) {
        const name = query.get('name') || query.get('username') || '';
        const id = query.get('id') || query.get('user_id') || '';
        if (path === '/funstat/users/resolve_username') return lookupJson('funstat:telegram_username', 'telegram_username', name);
        if (path === '/funstat/users/basic_info_by_id') {
            const found = await lookup('funstat:telegram_username', 'telegram_id', id);
            return found ? json(found.result, 200, savedHeader(found)) : notFound();
        }
        const stats = path.match(/^\/funstat\/users\/(\d+)\/(stats_min|stats)$/);
        if (stats) return lookupJson('funstat_stats:telegram_id', 'telegram_id', stats[1]);
        if (path === '/funstat/users/tme_profile' || path === '/funstat/tme/profile')
            return lookupJson('tme:telegram_username', 'telegram_username', name, { save: false });
        if (path.includes('balance')) return json({ balance: 312 });
        return json({ detail: 'Not in the demo: only the user search, basic info, stats and t.me profile work' }, 404);
    }

    async function nsAnalysis(path, body) {
        const domains = body.domains || [];
        const whois = path.endsWith('whois-analysis');
        const events = domains.map((domain, i) => {
            const mine = i % 3 !== 2;
            return whois
                ? {
                      type: 'domain',
                      domain,
                      ok: true,
                      done: i + 1,
                      total: domains.length,
                      whois: {
                          registrar: mine ? 'Another Registrar LLC' : 'Example Registrar, Inc.',
                          creation_date: `20${17 + (i % 8)}-04-02`,
                          emails: mine ? ['jordan@jexample.example'] : [],
                          org: mine ? 'Example Goods' : null,
                          country: 'US',
                          name_servers: ['ada.ns.cloudflare.com', 'rob.ns.cloudflare.com'],
                      },
                  }
                : {
                      type: 'domain',
                      domain,
                      done: i + 1,
                      total: domains.length,
                      fingerprint: {
                          url: `https://${domain}/`,
                          status_code: 200,
                          title: mine ? 'Example Goods' : 'Coming soon',
                          webserver: 'cloudflare',
                          tech: ['Cloudflare'],
                          tracking_ids: mine ? ['G-DEMO1234EX'] : [],
                          favicon: mine ? '-1294829354' : '',
                      },
                  };
        });
        events.push({ type: 'complete', no_response: [] });
        return ndjson(events, 250);
    }

    // -----------------------------------------------------------------------
    // fetch and EventSource
    // -----------------------------------------------------------------------
    function appPath(url) {
        if (url.origin !== location.origin) return null;
        let path = url.pathname;
        if (BASE) {
            if (!path.startsWith(BASE + '/') && path !== BASE) return null;
            path = path.slice(BASE.length) || '/';
        }
        if (path.startsWith('/static/') || path.startsWith('/demo/')) return null;
        return path;
    }

    window.fetch = async function (input, init = {}) {
        const url = new URL(input instanceof Request ? input.url : String(input), location.href);
        const path = appPath(url);
        if (path === null) return realFetch(input, init);
        const method = (init.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
        const body = method === 'GET' ? {} : await readBody(input, init);
        try {
            const answer = await route(method, path, url.searchParams, body);
            if (answer.status >= 400) console.debug('demo: not answered', answer.status, method, path + url.search);
            return answer;
        } catch (e) {
            console.error('demo:', method, path, e);
            return json({ detail: `The demo couldn't answer this (${e.message})` }, 500);
        }
    };

    class DemoEventSource extends EventTarget {
        constructor(url) {
            super();
            this.url = String(url);
            this.readyState = 0;
            this.onmessage = null;
            this.onerror = null;
            this.onopen = null;
            this.closed = false;
            setTimeout(() => this.run(), 0);
        }
        async run() {
            const response = await window.fetch(this.url);
            if (this.closed) return;
            this.readyState = 1;
            this.emit('open', new Event('open'));
            if (!response.ok || !response.body) {
                this.emit('error', new Event('error'));
                return;
            }
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';
            while (!this.closed) {
                const { value, done } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                const blocks = buffer.split('\n\n');
                buffer = blocks.pop();
                for (const block of blocks) {
                    const data = block
                        .split('\n')
                        .filter((l) => l.startsWith('data:'))
                        .map((l) => l.slice(5).trim())
                        .join('\n');
                    if (data && !this.closed) this.emit('message', new MessageEvent('message', { data }));
                }
            }
            reader.cancel().catch(() => {});
        }
        emit(type, event) {
            this.dispatchEvent(event);
            const handler = this['on' + type];
            if (typeof handler === 'function') handler.call(this, event);
        }
        close() {
            this.closed = true;
            this.readyState = 2;
        }
    }
    DemoEventSource.CONNECTING = 0;
    DemoEventSource.OPEN = 1;
    DemoEventSource.CLOSED = 2;
    window.EventSource = DemoEventSource;

    // -----------------------------------------------------------------------
    // Pages of one investigation. Only the sample's pages exist as files: GitHub Pages answers
    // the others with 404.html, which sends the visitor to the sample's page with the id asked
    // for (?demo_inv=); the page's id is then swapped before the app reads it.
    // -----------------------------------------------------------------------
    const INV_PAGE = /^\/(?:api\/investigations\/([0-9a-f-]{36})\/(view|notes\/view|report)|investigations\/([0-9a-f-]{36})\/graph)$/;
    const here = appPath(new URL(location.href)) || '';
    const isNotFound = document.querySelector('meta[name="demo-page"]')?.content === '404';
    const inPath = here.match(INV_PAGE);
    if (isNotFound && inPath && (inPath[1] || inPath[3]) !== C.sample) {
        const id = inPath[1] || inPath[3];
        const page = inPath[2] ? `/api/investigations/${C.sample}/${inPath[2]}` : `/investigations/${C.sample}/graph`;
        document.documentElement.style.visibility = 'hidden';
        location.replace(`${BASE}${page}?demo_inv=${id}${location.hash}`);
        return;
    }
    const pageInv = (() => {
        const asked = new URL(location.href).searchParams.get('demo_inv');
        if (asked && /^[0-9a-f-]{36}$/.test(asked)) return asked;
        if (here === '/notes/') {
            const saved = storage((s) => JSON.parse(s.getItem(STATE_KEY) || 'null'));
            return saved?.current || C.sample;
        }
        return null;
    })();

    function fixPageData(el) {
        if (!pageInv || pageInv === C.sample) return;
        if (el.id === 'investigationId' && el.tagName === 'SCRIPT') el.textContent = JSON.stringify(pageInv);
        for (const attr of ['href', 'src', 'action', 'data-args']) {
            const value = el.getAttribute?.(attr);
            if (value && value.includes(C.sample)) el.setAttribute(attr, value.split(C.sample).join(pageInv));
        }
    }

    // -----------------------------------------------------------------------
    // Pictures the pages point at the server for
    // -----------------------------------------------------------------------
    function fixImage(img) {
        const src = img.getAttribute('src') || '';
        const icon = src.match(/\/api\/oi\/icon\/([^?#]+)/);
        if (icon) {
            img.setAttribute('src', `https://www.google.com/s2/favicons?domain=${icon[1]}&sz=64`);
        } else if (/\/api\/investigations\/[^/]+\/(picture|graph\/image|note-images|files)/.test(src)) {
            img.removeAttribute('src');
            img.style.visibility = 'hidden';
        }
    }
    new MutationObserver((mutations) => {
        for (const m of mutations) {
            if (m.type === 'attributes') fixImage(m.target);
            else
                for (const node of m.addedNodes) {
                    if (node.nodeType !== 1) continue;
                    if (pageInv) {
                        fixPageData(node);
                        node.querySelectorAll?.('*').forEach(fixPageData);
                    }
                    if (node.tagName === 'IMG') fixImage(node);
                    else node.querySelectorAll?.('img[src*="/api/"]').forEach(fixImage);
                }
        }
    }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });

    // -----------------------------------------------------------------------
    // The demo's own bar, and links to the server that a static site can't answer
    // -----------------------------------------------------------------------
    document.addEventListener('click', (event) => {
        const a = event.target.closest?.('a[href]');
        if (!a) return;
        const href = a.getAttribute('href');
        if (/\/api\/investigations\/[^/]+\/(export|graph\/export)/.test(href)) {
            event.preventDefault();
            window.showTemporaryNotification?.("Export isn't available in the demo", 'info');
        }
    }, true);

    const INSTALL = `${C.repo || 'https://github.com/ayxkaddd/Osint-ToolKit'}#install`;

    function bar() {
        if (document.getElementById('demoBar')) return;
        const el = document.createElement('div');
        el.id = 'demoBar';
        el.className = 'demo-bar';
        el.innerHTML = `<span><strong>This is a demo.</strong> Every result is made up and nothing is really looked up. <a href="${INSTALL}" target="_blank" rel="noopener">Install the toolkit</a> to search for real.</span>
            <span class="demo-bar-links"><a href="${BASE}/investigations/${C.sample}/graph">Sample case</a><button type="button" id="demoReset">Reset demo</button></span>`;
        document.body.prepend(el);
        el.querySelector('#demoReset').addEventListener('click', () => {
            if (confirm('Forget your changes in the demo (investigations, notes, lookups)?')) window.demoReset();
        });
    }

    // The first visit, on whichever page it starts: people took the demo for the tool itself.
    // The key isn't one demoReset() forgets, and a rebuilt demo doesn't ask again.
    const TOLD_KEY = 'osint-demo-told';
    function welcome() {
        if (storage((s) => s.getItem(TOLD_KEY))) return;
        const el = document.createElement('dialog');
        el.id = 'demoWelcome';
        el.className = 'demo-welcome';
        el.setAttribute('aria-labelledby', 'demoWelcomeTitle');
        el.innerHTML = `<h2 id="demoWelcomeTitle">This is only a demo</h2>
            <p>You can click around and try every page, but <strong>all the results are made up</strong>. Whatever you search for, nothing is really looked up.</p>
            <p>To search for real emails, usernames, phones and domains, install OSINT Toolkit on your own computer. It's free and open source.</p>
            <div class="demo-welcome-buttons"><a href="${INSTALL}" target="_blank" rel="noopener">Install it from GitHub</a><button type="button" autofocus>Look around the demo</button></div>`;
        document.body.append(el);
        el.querySelector('button').addEventListener('click', () => el.close());
        el.addEventListener('close', () => {
            storage((s) => s.setItem(TOLD_KEY, '1'));
            el.remove();
        });
        el.showModal();
    }

    // The first lookup of a visit: made-up answers about someone's own email look real
    const NOTED_KEY = 'osint-demo-noted';
    let noted = false;
    function madeUp(value) {
        if (noted || !document.body) return;
        noted = true;
        try {
            if (sessionStorage.getItem(NOTED_KEY)) return;
        } catch (e) {
            // no storage: once a page
        }
        const el = document.createElement('div');
        el.id = 'demoNote';
        el.className = 'demo-note';
        el.setAttribute('role', 'status');
        el.innerHTML = `<p><strong>These results are made up.</strong> The demo didn't look up <span></span>. <a href="${INSTALL}" target="_blank" rel="noopener">Install the toolkit</a> to do it for real.</p><button type="button" aria-label="Close">&times;</button>`;
        const text = String(value ?? '').trim();
        el.querySelector('span').textContent = !text ? 'anything' : text.length > 40 ? text.slice(0, 39) + '…' : text;
        el.querySelector('button').addEventListener('click', () => {
            el.remove();
            try {
                sessionStorage.setItem(NOTED_KEY, '1');
            } catch (e) {
                // no storage: it comes back on the next page
            }
        });
        document.body.append(el);
    }

    function notices() {
        bar();
        welcome();
    }
    if (document.body) notices();
    else document.addEventListener('DOMContentLoaded', notices);

    // The sample's graph opens where the case starts, large enough to read (the app fits all of
    // it), until the visitor moves it: their view is then kept as in the app
    const sampleGraph = here === `/investigations/${C.sample}/graph` || (inPath && inPath[2] === 'view');
    if (sampleGraph && !pageInv) {
        const known = storage((s) => JSON.parse(s.getItem(STATE_KEY) || 'null'));
        const started = Date.now();
        const timer = setInterval(() => {
            if (known?.inv?.[C.sample]?.graph || Date.now() - started > 60000) return clearInterval(timer);
            const cy = [...document.querySelectorAll('div')].find((d) => d._cyreg?.cy)?._cyreg.cy;
            const first = cy?.nodes('[id ^= "e:email:"]').filter((n) => !n.incomers('node').length).first();
            if (!first?.length || !cy.width() || !first.data('placed')) return;
            clearInterval(timer);
            const zoom = 0.6;
            const { x, y } = first.position();
            setTimeout(() => cy.viewport({ zoom, pan: { x: (cy.width() > 1000 ? 460 : 140) - x * zoom, y: 200 - y * zoom } }), 300);
        }, 150);
    }
})();
