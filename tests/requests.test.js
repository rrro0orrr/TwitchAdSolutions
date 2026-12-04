const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { readScript, createScriptContext } = require('./scripts');

const mainFiles = ['vaft/vaft.user.js', 'vaft/vaft-ublock-origin.js',
    'video-swap-new/video-swap-new.user.js', 'video-swap-new/video-swap-new-ublock-origin.js'];
function harness(file, bindings = {}) {
    return createScriptContext(readScript(file), {
        console: { log() {}, error() {} }, URL, Request, Response, Headers, Blob,
        Uint8Array, atob, AbortController, DOMException, setTimeout, clearTimeout, postMessage() {}, ...bindings
    });
}

for (const file of mainFiles.filter(file => file.startsWith('video-swap-new'))) {
    test('synthetic resilience: query playlist reaches processor in ' + file, async () => {
        const context = harness(file, { fetch: async () => new Response('#EXTM3U\n') });
        context.processM3U8 = async () => 'processed';
        context.hookWorkerFetch();
        const result = await context.fetch('https://cdn.invalid/live.m3u8?token=fixture');
        assert.equal(await result.text(), 'processed', 'query playlist bypassed processor');
        context.StreamInfosByUrl['https://cdn.invalid/opaque?token=fixture'] = {};
        assert.equal(await (await context.fetch('https://cdn.invalid/opaque?token=fixture')).text(), 'processed');
    });
}

for (const file of mainFiles.filter(file => file.startsWith('vaft'))) {
    test('synthetic resilience: CSAI logs distinguish a disabled setting from an uncovered host in ' + file, async () => {
        const logs = [];
        const window = { fetch: async () => new Response('passed') };
        const context = harness(file, {
            window, console: { log: line => logs.push(line) },
            playerBufferState: {}, csaiRequestCounts: Object.create(null)
        });
        context.hookFetch();
        const covered = 'https://edge.ads.twitch.tv/ads';
        await assert.rejects(window.fetch(covered + '?bp=preroll'), /Failed to fetch/);
        assert.match(logs.at(-1), /BLOCKED/);
        const uncovered = await window.fetch('https://other.amazon-adsystem.com/ads');
        assert.equal(await uncovered.text(), 'passed');
        assert.match(logs.at(-1), /let through \(outside CSAI blocking rules\)/);
        context.BlockClientSideAds = false;
        assert.equal(await (await window.fetch(covered + '?bp=midroll')).text(), 'passed');
        assert.match(logs.at(-1), /let through \(blockClientSideAds is off\)/);
    });

    test('synthetic resilience: redirected master resolves all URI forms in ' + file, async () => {
        const master = '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="audio",URI="audio/index.m3u8"\n'
            + '#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=1280x720,CODECS="avc1.4d4028"\nvideo/index.m3u8\n';
        const context = harness(file, { fetch: async () => {
            const response = new Response(master);
            Object.defineProperty(response, 'url', { value: 'https://cdn.invalid/redirected/master.m3u8' });
            return response;
        } });
        context.hookWorkerFetch();
        const result = await (await context.fetch('https://usher.ttvnw.net/api/v2/channel/hls/fixture.m3u8')).text();
        assert.ok(result.split('\n').some(line => line === 'https://cdn.invalid/redirected/video/index.m3u8'), 'wrong redirected video base');
        assert.ok(result.includes('URI="https://cdn.invalid/redirected/audio/index.m3u8"'), 'unresolved audio group');
    });

    test('synthetic resilience: failed recovery drops the cached stream session in ' + file, async () => {
        const messages = [];
        let session = 0;
        const context = harness(file, { postMessage: message => messages.push(message), fetch: async url => {
            if (String(url).includes('/channel/hls/')) {
                session++;
                return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=1280x720,CODECS="avc1.4d4028"\n'
                    + 'https://cdn.invalid/session' + session + '/index.m3u8\n');
            }
            return new Response('#EXTM3U\n#EXTINF:2.0,live\nhttps://cdn.invalid/segment.ts\n');
        } });
        context.hookWorkerFetch();
        const master = async () => (await context.fetch('https://usher.ttvnw.net/api/v2/channel/hls/fixture.m3u8')).text();
        assert.ok((await master()).includes('/session1/'));
        const first = context.StreamInfos.fixture;
        first.IsShowingAd = true;
        assert.ok((await master()).includes('/session1/'), 'an ordinary reload keeps the cached session');
        assert.equal(context.StreamInfos.fixture, first);
        context.DiscardStreamSessionUntil = Date.now() + 15000;
        assert.ok((await master()).includes('/session3/'), 'the retry was handed the stale cached playlist');
        assert.notEqual(context.StreamInfos.fixture, first);
        assert.equal(context.StreamInfos.fixture.IsShowingAd, false);
        assert.equal(context.DiscardStreamSessionUntil, 0, 'the request is used once');
        const banner = messages.filter(message => message.key === 'UpdateAdBlockBanner').at(-1);
        assert.equal(banner?.hasAds, false, 'the page was left in the dropped session\'s ad break');
        assert.ok((await master()).includes('/session3/'), 'the new session is cached again');
        context.DiscardStreamSessionUntil = Date.now() - 1;
        assert.ok((await master()).includes('/session3/'), 'an expired request must not drop a session');
    });

    test('synthetic resilience: drift stops on the original element after replacement in ' + file, () => {
        const callbacks = [], timers = new Map();
        const original = { playbackRate: 1.5 };
        const replacement = { playbackRate: 1.75, buffered: { length: 1, end: () => 11 }, currentTime: 10 };
        const context = harness(file, {
            driftCatchUpInterval: null, driftCatchUpTimeout: null, driftCorrectionStop: null,
            setInterval(fn) { callbacks.push(fn); return 1; }, clearInterval() {},
            setTimeout(fn) { timers.set(1, fn); return 1; }, clearTimeout(id) { timers.delete(id); }
        });
        context.getPlayerVideoElement = () => replacement;
        context.startDriftCorrection(original);
        callbacks[0]();
        assert.equal(replacement.playbackRate, 1.75, 'drift changed the replacement element');
        assert.equal(original.playbackRate, 1.5, 'original speed was not restored');
        assert.equal(timers.size, 0);
    });
}

for (const file of mainFiles) {
    test('synthetic resilience: rewrites Request playback tokens while preserving fetch options in ' + file, async () => {
        let received;
        const window = { fetch: async (input, init) => {
            received = new Request(input, init);
            return new Response('{}');
        } };
        const context = harness(file, { window });
        context.postTwitchWorkerMessage = () => {};
        context.hookFetch();
        const controller = new AbortController();
        const request = new Request('https://gql.twitch.tv/gql', {
            method: 'POST', credentials: 'include', signal: controller.signal,
            body: JSON.stringify([
                { operationName: 'PlaybackAccessToken', variables: { playerType: 'site' } },
                { operationName: 'Unrelated', variables: { playerType: 'keep' } }
            ])
        });
        const init = Object.create({ headers: { 'X-Fixture': 'override' }, cache: 'no-store' });
        await window.fetch(request, init);
        assert.deepEqual((await received.json()).map(operation => operation.variables.playerType), ['popout', 'keep']);
        assert.equal(received.headers.get('X-Fixture'), 'override');
        assert.equal(received.credentials, 'include');
        assert.equal(received.cache, 'no-store');
        controller.abort();
        assert.equal(received.signal.aborted, true);
    });

    test('synthetic resilience: picture-in-picture batch preserves other operations in ' + file, async () => {
        const calls = [];
        const window = { fetch: async (...args) => { calls.push(args); return new Response('{}'); } };
        const context = harness(file, { window });
        context.postTwitchWorkerMessage = () => {};
        context.hookFetch();
        const other = { operationName: 'OtherOperation', variables: { playerType: 'keep-me' } };
        await window.fetch('https://gql.twitch.tv/gql', { method: 'POST', body: JSON.stringify([
            { operationName: 'PlaybackAccessToken', variables: { playerType: 'picture-by-picture' } }, other,
            { operationName: 'PlaybackAccessToken', variables: { playerType: 'site' } }
        ]) });
        assert.notEqual(calls[0][1].body, '', 'entire GraphQL batch erased');
        const body = JSON.parse(calls[0][1].body);
        assert.deepEqual(body[1], other);
        assert.notEqual(body[2].variables.playerType, 'site', 'other token requests are still forced');
        if (file.startsWith('vaft/')) {
            // vaft 68.5.42: Twitch's picture-by-picture player keeps its own (ad-free) token type.
            assert.equal(body[0].variables.playerType, 'picture-by-picture', 'picture-by-picture token must keep its own type');
        } else {
            assert.notEqual(body[0].variables.playerType, 'picture-by-picture');
        }
    });

    test('synthetic resilience: unrelated host cannot overwrite GQL headers in ' + file, async () => {
        const window = { fetch: async () => new Response('{}') };
        const context = harness(file, { window });
        context.postTwitchWorkerMessage = () => {};
        context.hookFetch();
        context.AuthorizationHeader = 'OAuth twitch';
        for (const url of ['https://example.invalid/pixel?gql=true', 'https://gql.twitch.tv.evil.invalid/gql',
            'https://gql.twitch.tv/unrelated', 'https://user:pass@gql.twitch.tv/gql', 'http://gql.twitch.tv/gql']) {
            await window.fetch(url, { headers: { Authorization: 'Bearer unrelated' } });
            assert.equal(context.AuthorizationHeader, 'OAuth twitch', 'unrelated authorization captured');
        }
    });
}

test('synthetic resilience: strip forwards GQL fetch without options', async () => {
    const calls = [];
    const window = { fetch: async (...args) => { calls.push(args); return new Response('{}'); } };
    const context = harness('strip/strip.user.js', { window });
    context.hookFetch();
    await window.fetch('https://gql.twitch.tv/gql');
    assert.equal(calls.length, 1);
});

for (const file of [...mainFiles.filter(file => file.startsWith('video-swap-new')), 'strip/strip.user.js']) {
    for (const master of file.startsWith('video-swap-new') ? [false, true] : [false]) {
        test('synthetic resilience: interrupted playlist body falls back in ' + file + ', master=' + master, () => {
            // Isolate unhandled rejections so a broken hook cannot hang the test runner.
            const program = `
                const {readScript,createScriptContext}=require('./tests/scripts');
                process.on('unhandledRejection',()=>{});
                const c=createScriptContext(readScript(${JSON.stringify(file)}),{
                    console:{log(){}},URL,Request,Response,Headers,Blob,Uint8Array,atob,
                    setTimeout,clearTimeout,postMessage(){},
                    fetch:async()=>({status:200,text:async()=>{throw new Error('interrupted')}})
                });
                const url=${JSON.stringify(master ? 'https://usher.ttvnw.net/api/v2/channel/hls/fixture.m3u8?token=fixture' : 'https://cdn.invalid/live.m3u8')};
                if(c.M3U8Whitelist)c.M3U8Whitelist.add(url);
                c.hookWorkerFetch();
                Promise.race([c.fetch(url).then(()=> 'resolved',e=>'rejected:'+e.message),
                    new Promise(r=>setTimeout(()=>r('pending'),100))]).then(value=>process.stdout.write(value));
            `;
            const result = execFileSync(process.execPath, ['-e', program], { encoding: 'utf8', timeout: 5000 });
            assert.equal(result, master ? 'rejected:interrupted' : 'resolved', 'interrupted body did not follow the expected fallback behavior');
        });
    }
}

test('synthetic resilience: strip rewrites only valid Twitch GQL requests', async () => {
    const calls = [];
    const window = { fetch(...args) { calls.push(args); return Promise.resolve(new Response('ok')); } };
    const context = createScriptContext(readScript('strip/strip.user.js'), {
        window, URL, Request, Response, console: { log() {} }, loggedCsaiTypes: new Set()
    });
    context.ForceAccessTokenPlayerType = 'popout';
    context.hookFetch();
    const body = JSON.stringify({ operationName: 'PlaybackAccessToken', variables: { playerType: 'site' } });
    for (const input of ['https://gql.twitch.tv/gql', new URL('https://gql.twitch.tv/gql'), new Request('https://gql.twitch.tv/gql')]) {
        const init = { body };
        await window.fetch(input, init);
        assert.equal(JSON.parse(init.body).variables.playerType, 'popout');
    }
    for (const input of ['https://gql.twitch.tv.evil.example/gql', 'https://example.com/?gql', 'https://user@gql.twitch.tv/gql', 'https://gql.twitch.tv/other']) {
        const init = { body };
        await window.fetch(input, init);
        assert.equal(init.body, body);
    }
    const bad = { body: 'PlaybackAccessToken {' };
    await window.fetch('https://gql.twitch.tv/gql', bad);
    assert.equal(bad.body, 'PlaybackAccessToken {');
    context.DisableMatureConentPopup = true;
    await window.fetch('https://gql.twitch.tv/gql', { body: '{' });
    await window.fetch('https://gql.twitch.tv/gql');
    assert.equal(calls.length, 10);
});

for (const file of mainFiles) {
    test('synthetic resilience: forwards malformed playback token bodies in ' + file, async () => {
        const calls = [];
        const window = { fetch: async (...args) => { calls.push(args); return new Response('{}'); } };
        const context = harness(file, { window });
        context.postTwitchWorkerMessage = () => {};
        context.hookFetch();
        const body = '{"operationName":"PlaybackAccessToken"';
        const url = 'https://gql.twitch.tv/gql';
        await window.fetch(url, { method: 'POST', body });
        assert.equal(calls.length, 1);
        assert.equal(calls[0][0], url);
        assert.equal(calls[0][1].body, body);
    });

    test('synthetic resilience: expires cached recovery playlists in ' + file, () => {
        let now = 100000;
        const context = harness(file, { Date: class extends Date { static now() { return now; } } });
        const stream = context.createStreamInfo('fixture', '', '');
        const live = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:100\n#EXTINF:2,live\nhttps://fixture.invalid/cached.ts\n';
        const ads = '#EXTM3U\n#EXTINF:2,ad\nhttps://fixture.invalid/stitched-ad.ts\n';
        context.stripAdSegments(live, false, stream);
        now += 30000;
        assert.ok(context.stripAdSegments(ads, false, stream).includes('cached.ts'));
        now++;
        assert.ok(!context.stripAdSegments(ads, false, stream).includes('cached.ts'));
        assert.equal(stream.RecoverySegments.length, 0);
        assert.equal(stream.RecoveryM3U8, null);
        assert.equal(stream.RecoveryStartSeq, undefined);
    });
}

for (const file of mainFiles.filter(file => file.startsWith('video-swap-new'))) {
    test('synthetic resilience: retains the latest paused stream when pruning in ' + file, () => {
        const now = 10000000;
        const context = harness(file, { Date: class extends Date { static now() { return now; } } });
        const old = context.createStreamInfo('old', '');
        const paused = context.createStreamInfo('paused', '');
        const oldUrl = 'https://fixture.invalid/old.m3u8';
        const sharedUrl = 'https://fixture.invalid/shared.m3u8';
        const variant = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=1280x720\n';
        old.LastSeenAt = now - context.StreamInfoMaxAgeMs - 2000;
        paused.LastSeenAt = old.LastSeenAt + 1000;
        Object.assign(context.StreamInfos, { old, paused });
        context.setStreamInfoUrls(old, variant + oldUrl + '\n' + variant + sharedUrl);
        context.setStreamInfoUrls(paused, variant + sharedUrl);
        context.pruneStreamInfos();

        assert.equal(context.StreamInfos.old, undefined);
        assert.equal(context.StreamInfosByUrl[oldUrl], undefined);
        assert.equal(context.StreamInfos.paused, paused);
        assert.equal(context.StreamInfosByUrl[sharedUrl], paused);
    });
}
