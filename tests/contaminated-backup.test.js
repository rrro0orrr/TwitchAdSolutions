const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
let acorn;
try { acorn = require('acorn'); } catch { acorn = require('internal/deps/acorn/acorn/dist/acorn'); }

for (const file of ['vaft.user.js', 'vaft-ublock-origin.js']) {
    function fixture(cleanType = null, partialType = null, backupSeq = 100, refuseSignedOut = false) {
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
        const messages = [], tokens = [], auth = [], variants = [];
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
        context.getAccessToken = async (_channel, type, signedOut) => {
            tokens.push(type);
            auth.push([type, signedOut]);
            if (refuseSignedOut === 'missing' && signedOut) return { status: 200, json: async () => ({ data: {} }) };
            return { status: 200, json: async () => ({ data: { streamPlaybackAccessToken: { signature: 'sig', value: type + (refuseSignedOut && signedOut ? ':out' : '') } } }) };
        };
        const fetch = async input => {
            const u = new URL(input);
            if (u.hostname === 'usher.ttvnw.net' && u.searchParams.get('token').endsWith(':out')) return new Response('', { status: 404 });
            if (u.hostname === 'usher.ttvnw.net') return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1920x1080,CODECS="avc1.4d4028",FRAME-RATE=60\nhttps://fixture.invalid/backup-' + u.searchParams.get('token') + '.m3u8\n');
            const type = u.pathname.slice(8, -5);
            variants.push(type);
            const clean = Array.isArray(cleanType) ? cleanType.includes(type) : type === cleanType;
            const seq = typeof backupSeq === 'function' ? backupSeq(type, tokens.filter(t => t === type).length) : typeof backupSeq === 'object' ? (backupSeq[type] ?? 100) : backupSeq;
            const text = playlist(!clean, type, seq);
            return new Response(text + (type === partialType ? '#EXTINF:2.000,live\nhttps://fixture.invalid/partial-live.ts\n' : ''));
        };
        context.fetch = fetch;
        return { stream, context, tokens, auth, variants, messages, poll: () => context.processM3U8(url, playlist(true, 'main'), fetch), advance: ms => { now += ms; }, setClean: t => { cleanType = t; }, setSequences: seq => { backupSeq = seq; } };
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

    test(file + ': incompatible clean backup does not stop a later aligned clean candidate', async () => {
        for (const siteSeq of [0, 1000]) {
            const h = fixture(['site', 'site-IOS'], null, { site: siteSeq });
            const result = await h.poll();
            assert.ok(result.includes('/site-IOS.ts'));
            assert.equal(h.stream.ActiveBackupPlayerType, 'site-IOS');
            assert.equal(h.stream.MainHeldForAdsAt, 0);
        }
    });

    test(file + ': incompatible contaminated fallback after a prior clean commit can retry', async () => {
        const h = fixture('site', null, { autoplay: 0 });
        await h.poll();
        assert.equal(h.stream.LastCommittedBackupPlayerType, 'site');
        h.setClean(null);
        h.advance(2000);
        await h.poll();
        assert.equal(h.stream.ActiveBackupPlayerType, null);
        assert.ok(h.stream.MainHeldForAdsAt > 0);
        assert.equal(h.stream.MainHeldRetryAt, h.context.Date.now() + 30000);
        const tokens = h.tokens.length;
        h.advance(10000);
        await h.poll();
        assert.equal(h.tokens.length, tokens, 'no fresh sessions during the continuity hold');
        h.setClean('site-IOS');
        h.advance(21000);
        const result = await h.poll();
        assert.ok(result.includes('/site-IOS.ts'));
        assert.equal(h.stream.ActiveBackupPlayerType, 'site-IOS');
    });

    test(file + ': retained session recheck skips incompatible clean session and recovers with aligned session', async () => {
        const h = fixture(null, null, { site: 0, autoplay: 0 });
        await h.poll();
        const tokens = h.tokens.length;
        h.setClean(['site', 'site-IOS']);
        for (let i = 0; i < 7 && !h.stream.ActiveBackupPlayerType; i++) {
            h.advance(1500);
            await h.poll();
        }
        assert.equal(h.tokens.length, tokens);
        assert.equal(h.stream.ActiveBackupPlayerType, 'site-IOS');
        assert.equal(h.stream.MainHeldRetryAt, 0);
        assert.ok(h.stream.HeldSessionRecheck.rejectedContinuity > 0);
        assert.ok(h.stream.HeldSessionRecheck.sessions.has('site'), 'incompatible session retained rather than incorrectly committed');
    });

    test(file + ': signed-out 404s immediately retry the refused candidate signed in', async () => {
        const h = fixture('site', null, 100, true);
        const result = await h.poll();
        assert.equal(h.stream.SignedInBackupFallback, true);
        assert.ok(h.auth.some(([type, signedOut]) => type === 'site' && signedOut));
        assert.ok(h.auth.some(([type, signedOut]) => type === 'site' && !signedOut));
        assert.ok(result.includes('/site.ts'));
        assert.equal(h.stream.ActiveBackupPlayerType, 'site');
        assert.equal(h.auth.filter(([type]) => type === 'site').length, 2);
    });

    test(file + ': missing token threshold schedules the refused types once signed in', async () => {
        const h = fixture('dashboard', null, 100, 'missing');
        await h.poll();
        assert.equal(h.stream.ActiveBackupPlayerType, 'dashboard');
        assert.equal(h.auth.filter(([type, signedOut]) => type === 'channel_home_live' && !signedOut).length, 1);
    });

    test(file + ': incompatible cached master is retired for the next bounded search', async () => {
        const h = fixture('site', null, (type, count) => type === 'site' && count > 1 ? 100 : 0);
        await h.poll();
        assert.equal(h.stream.ActiveBackupPlayerType, null);
        assert.equal(h.stream.BackupEncodingsM3U8Cache.site, null);
        h.advance(31000);
        const result = await h.poll();
        assert.ok(result.includes('/site.ts'));
        assert.equal(h.stream.ActiveBackupPlayerType, 'site');
        assert.ok(h.tokens.filter(t => t === 'site').length > 1);
    });

    test(file + ': a prior clean commit does not allow an all-ad backup after main is held', async () => {
        const h = fixture('site', null, { autoplay: 0 });
        await h.poll();
        h.setClean(null);
        h.advance(2000);
        await h.poll();
        assert.equal(h.stream.ActiveBackupPlayerType, null);
        h.setSequences(100);
        h.advance(31000);
        const result = await h.poll();
        assert.ok(result.includes('/main.ts'));
        assert.equal(h.stream.ActiveBackupPlayerType, null);
        assert.ok(h.stream.MainHeldForAdsAt > 0);
    });

    test(file + ': continuity previews early release without changing state or rebasing', () => {
        const h = fixture();
        const at = offset => new Date(h.context.Date.now() + offset).toISOString();
        const main = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:100\n#EXT-X-PROGRAM-DATE-TIME:' + at(0) + '\n#EXTINF:2,ad\nmain.ts\n';
        let backup = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:85\n#EXT-X-DATERANGE:CLASS="twitch-stitched-ad",START-DATE="' + at(-30000) + '",DURATION=30\n';
        for (let i = 0; i < 15; i++) {
            backup += '#EXT-X-PROGRAM-DATE-TIME:' + at(-30000 + i * 2000) + '\n#EXTINF:2,ad\nad' + i + '.ts\n';
        }
        const marker = '#EXT-X-DATERANGE:CLASS="twitch-stream-source",STREAM-SOURCE="live",START-DATE="' + at(0) + '"\n';
        const live = '#EXT-X-PROGRAM-DATE-TIME:' + at(0) + '\n#EXTINF:2,live\nlive1.ts\n#EXT-X-PROGRAM-DATE-TIME:' + at(2000) + '\n#EXTINF:2,live\nlive2.ts\n';
        assert.ok(h.context.getBackupContinuityIssue(main, backup + live, h.stream, 'site', true), 'no live marker, no release');
        assert.equal(h.context.getBackupContinuityIssue(main, backup + marker + live, h.stream, 'site', true), '');
        assert.equal(h.stream.EarlyReleasedSources.size, 0, 'preview must not mutate state');
        assert.ok(h.context.getBackupContinuityIssue(main, backup + marker + live, h.stream, 'site', false));
    });
}
