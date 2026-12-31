const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
let acorn;
try { acorn = require('acorn'); } catch { acorn = require('internal/deps/acorn/acorn/dist/acorn'); }

for (const file of ['vaft.user.js', 'vaft-ublock-origin.js']) {
    function fixture(cleanType = null, partialType = null, backupSeq = 100) {
        const source = fs.readFileSync(path.join(__dirname, '../vaft', file), 'utf8').replace(/^twitch-videoad\.js text\/javascript\r?\n/, '');
        const declarations = [];
        function visit(node) {
            if (!node || typeof node !== 'object') return;
            if (node.type === 'FunctionDeclaration') declarations.push(source.slice(node.start, node.end));
            for (const val of Object.values(node)) {
                if (Array.isArray(val)) val.forEach(visit);
                else if (val && typeof val === 'object') visit(val);
            }
        }
        visit(acorn.parse(source, { ecmaVersion: 2022 }));
        let now = 1000000;
        const messages = [], tokens = [], variants = [];
        const context = vm.createContext({ console: { log() {}, error() {} }, URL, Response, Request, Headers, Blob, AbortController, DOMException, Uint8Array, atob, setTimeout, clearTimeout, Date: class extends Date { static now() { return now; } }, postMessage: m => messages.push(m) });
        vm.runInContext(declarations.join('\n'), context);
        vm.runInContext('declareOptions(globalThis)', context);
        const url = 'https://fixture.invalid/main.m3u8';
        const stream = context.createStreamInfo('fixture', '', '');
        stream.Urls[url] = { Resolution: '1920x1080', FrameRate: 60, Codecs: 'avc1.4d4028' };
        context.StreamInfosByUrl[url] = stream;
        context.StreamInfos.fixture = stream;
        context.ActiveStreamInfo = stream;
        const playlist = (tag, type, seq = 100) => '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:' + seq + '\n' + (tag ? '#EXT-X-DATERANGE:CLASS="twitch-stitched-ad"\n' : '') + '#EXT-X-PROGRAM-DATE-TIME:' + new Date(now).toISOString() + '\n#EXTINF:2.000,' + (tag ? 'ad' : 'live') + '\nhttps://fixture.invalid/' + type + '.ts\n';
        context.getAccessToken = async (_channel, type) => {
            tokens.push(type);
            return { status: 200, json: async () => ({ data: { streamPlaybackAccessToken: { signature: 'sig', value: type } } }) };
        };
        const fetch = async input => {
            const u = new URL(input);
            if (u.hostname === 'usher.ttvnw.net') return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1920x1080,CODECS="avc1.4d4028",FRAME-RATE=60\nhttps://fixture.invalid/backup-' + u.searchParams.get('token') + '.m3u8\n');
            const type = u.pathname.slice(8, -5);
            variants.push(type);
            const text = playlist(type !== cleanType, type, backupSeq);
            return new Response(text + (type === partialType ? '#EXTINF:2.000,live\nhttps://fixture.invalid/partial-live.ts\n' : ''));
        };
        context.fetch = fetch;
        return { stream, context, tokens, variants, messages, poll: () => context.processM3U8(url, playlist(true, 'main'), fetch), advance: ms => { now += ms; }, setClean: t => { cleanType = t; } };
    }

    test(file + ': all contaminated backups keep main and are rechecked without fresh tokens during hold', async () => {
        const h = fixture();
        const result = await h.poll();
        assert.ok(result.includes('/main.ts'));
        assert.equal(h.stream.ActiveBackupPlayerType, null);
        assert.ok(h.stream.MainHeldForAdsAt > 0);
        assert.ok(h.stream.MainHeldRetryAt > 0);
        assert.ok(h.stream.HeldSessionRecheck.sessions.has('autoplay'));
        assert.ok(h.context.AdSegmentCache.has('https://fixture.invalid/main.ts'));
        const tokens = h.tokens.length, variants = h.variants.length;
        assert.ok(tokens > 1);
        h.advance(2000);
        await h.poll();
        assert.equal(h.tokens.length, tokens);
        assert.ok(h.variants.length > variants);
        h.advance(10000);
        await h.poll();
        assert.ok(h.tokens.length > tokens, 'fresh search must resume after hold');
        assert.equal(h.stream.ActiveBackupPlayerType, null);
    });

    test(file + ': clean alternate still wins immediately', async () => {
        const h = fixture('site');
        const result = await h.poll();
        assert.ok(result.includes('/site.ts'));
        assert.equal(h.stream.ActiveBackupPlayerType, 'site');
        assert.equal(h.stream.MainHeldRetryAt, 0);
    });

    test(file + ': a newly clean candidate is selected after bounded hold', async () => {
        const h = fixture();
        await h.poll();
        h.setClean('site');
        h.advance(11000);
        const result = await h.poll();
        assert.ok(result.includes('/site.ts'));
        assert.equal(h.stream.ActiveBackupPlayerType, 'site');
        assert.equal(h.stream.MainHeldForAdsAt, 0);
        assert.equal(h.stream.MainHeldRetryAt, 0);
    });

    test(file + ': retained autoplay session can become clean without a new token', async () => {
        const h = fixture();
        await h.poll();
        const tokens = h.tokens.length;
        h.setClean('autoplay');
        for (let i = 0; i < 4 && !h.stream.ActiveBackupPlayerType; i++) {
            h.advance(1500);
            await h.poll();
        }
        assert.equal(h.tokens.length, tokens);
        assert.equal(h.stream.ActiveBackupPlayerType, 'autoplay');
        assert.equal(h.stream.MainHeldRetryAt, 0);
    });

    test(file + ': partially playable last resort still provides live content', async () => {
        const h = fixture(null, 'autoplay');
        const result = await h.poll();
        assert.ok(result.includes('/partial-live.ts'));
        assert.equal(h.stream.ActiveBackupPlayerType, 'autoplay');
        assert.equal(h.stream.MainHeldRetryAt, 0);
        assert.ok(h.context.AdSegmentCache.has('https://fixture.invalid/autoplay.ts'));
        assert.equal(h.context.AdSegmentCache.has('https://fixture.invalid/partial-live.ts'), false);
    });

    test(file + ': incompatible clean backup retains the existing no-retry hold', async () => {
        const h = fixture('site', null, 0);
        const result = await h.poll();
        assert.ok(result.includes('/main.ts'));
        assert.equal(h.stream.ActiveBackupPlayerType, null);
        assert.ok(h.stream.MainHeldForAdsAt > 0);
        assert.equal(h.stream.MainHeldRetryAt, 0);
        const tokens = h.tokens.length;
        h.advance(12000);
        await h.poll();
        assert.equal(h.tokens.length, tokens);
    });
}
