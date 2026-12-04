const test = require('node:test');
const assert = require('node:assert/strict');
const { readScript, createScriptContext } = require('./scripts');

const files = ['video-swap-new/video-swap-new.user.js', 'video-swap-new/video-swap-new-ublock-origin.js'];

for (const file of files) {
    test('synthetic resilience: returns to native variants with query strings or no extension in ' + file, async () => {
        const live = '#EXTM3U\n#EXTINF:2,live\nhttps://cdn.invalid/segment.ts\n';
        const variant = url => '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1280x720\n' + url;
        const master = 'https://usher.ttvnw.net/api/v2/channel/hls/fixture.m3u8';
        const backup = 'https://cdn.invalid/backup.m3u8';
        for (const path of ['native.m3u8?fixture=yes', 'opaque-path']) {
            const native = 'https://cdn.invalid/' + path;
            const messages = [];
            const requests = [];
            const context = createScriptContext(readScript(file), {
                URL, Response, console: { log() {} }, postMessage: message => messages.push(message),
                fetch: async url => {
                    requests.push(url);
                    return new Response(url === master ? variant(native) : live);
                }
            });
            context.hookWorkerFetch();
            assert.equal(await (await context.fetch(master)).text(), variant(native));
            const stream = context.StreamInfos.fixture;
            assert.equal(await (await context.fetch(master)).text(), variant(native));
            assert.equal(context.StreamInfos.fixture, stream, 'cached master was dropped during reload');
            stream.BackupEncodings = variant(backup);
            context.setStreamInfoUrls(stream, stream.BackupEncodings);
            requests.length = 0;
            for (let poll = 0; poll < 2; poll++) {
                assert.equal(await (await context.fetch(backup)).text(), live);
            }
            assert.deepEqual(requests, [backup, native, backup, native]);
            assert.equal(stream.BackupEncodings, null);
            assert.equal(messages.filter(message => message.key === 'UboReloadPlayer').length, 1);
        }
    });

    test('synthetic resilience: times out stalled media fetches and bodies in ' + file, async () => {
        const master = url => '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1280x720\n' + url;
        const live = '#EXTM3U\n#EXTINF:2,live\nhttps://cdn.invalid/live.ts\n';
        const ad = live.replace('#EXTINF:2,live', '#EXT-X-DATERANGE:CLASS="twitch-stitched-ad",TYPE="MIDROLL"\n#EXTINF:2,ad');
        const native = 'https://cdn.invalid/native.m3u8';
        const backup = 'https://cdn.invalid/backup.m3u8';
        for (const probeNative of [false, true]) {
            const timers = new Map();
            let nextTimer = 0;
            const context = createScriptContext(readScript(file), {
                URL, console: { log() {}, error() {} }, postMessage() {},
                setTimeout: callback => { timers.set(++nextTimer, callback); return nextTimer; },
                clearTimeout: id => timers.delete(id)
            });
            context.OPT_BACKUP_PLAYER_TYPES = ['site'];
            context.getAccessToken = async () => Response.json({
                streamPlaybackAccessToken: { signature: 'fixture', value: 'fixture' }
            });
            const stream = context.createStreamInfo('fixture', '');
            stream.Encodings = master(native);
            context.setStreamInfoUrls(stream, stream.Encodings);
            if (probeNative) {
                stream.BackupEncodings = master(backup);
                context.setStreamInfoUrls(stream, stream.BackupEncodings);
            }
            let signal;
            const started = Promise.withResolvers();
            const input = probeNative ? live : ad;
            const result = context.processM3U8(probeNative ? backup : native, input, async (url, options) => {
                if (new URL(url).hostname === 'usher.ttvnw.net') return new Response(master(backup));
                signal = options?.signal;
                const stall = () => new Promise((resolve, reject) => {
                    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
                    started.resolve();
                });
                return probeNative ? { status: 200, text: stall } : stall();
            });
            await started.promise;
            assert.ok(signal, 'media fetch has no timeout signal');
            assert.equal(timers.size, 1, 'deadline must remain active through the media body');
            timers.values().next().value();
            assert.equal(await result, input);
            assert.equal(signal.aborted, true);
            assert.equal(timers.size, 0);
        }
    });

    test('synthetic resilience: reload preserves user changes and ignores unrelated media in ' + file, () => {
        const active = { muted: false };
        const unrelated = { muted: true };
        const timers = [];
        const values = new Map([['video-muted', '{"default":false}'], ['volume', '0.5']]);
        const current = {
            player: {
                core: { state: { muted: false, volume: 0.5, quality: { group: '720p' } } },
                isPaused: () => false, getHTMLVideoElement: () => active, play: async () => {}
            },
            state: { setSrc() {} }
        };
        const document = Object.assign(new EventTarget(), {
            querySelector: () => unrelated,
            getElementsByTagName: () => [unrelated, active]
        });
        const context = createScriptContext(readScript(file), {
            window: { location: { href: 'https://www.twitch.tv/fixture' } },
            document, localStorageHookFailed: true,
            localStorage: {
                getItem: key => values.get(key) ?? null,
                setItem: (key, value) => values.set(key, value),
                removeItem: key => values.delete(key)
            },
            setTimeout: callback => timers.push(callback)
        });
        context.getPlayerAndState = () => current;
        context.recordTASDiagnostic = () => {};
        context.ReloadCooldownSeconds = 0;

        context.reloadTwitchPlayer(false, 'early');
        assert.equal(active.muted, false);
        active.muted = true;
        values.set('video-muted', '{"default":true}');
        document.dispatchEvent(new Event('canplay'));
        for (const callback of timers) callback();
        assert.equal(active.muted, true);
        assert.equal(unrelated.muted, true);
        assert.equal(values.get('video-muted'), '{"default":true}');
        assert.equal(values.has('video-quality'), false);
    });

    test('synthetic resilience: backup merge preserves variants without resolution in ' + file, async () => {
        const video = 'https://cdn.invalid/video.m3u8';
        const audio = 'https://cdn.invalid/audio.m3u8';
        const backup = 'https://cdn.invalid/backup.m3u8';
        const videoAttributes = '#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=1280x720';
        const audioAttributes = '#EXT-X-STREAM-INF:BANDWIDTH=128000,CODECS="mp4a.40.2"';
        const media = '#EXTM3U\n#EXTINF:2,\nhttps://cdn.invalid/segment.ts\n';
        const context = createScriptContext(readScript(file), {
            URL, console: { log() {}, error() {} }, postMessage() {}
        });
        context.getAccessToken = async () => Response.json({
            streamPlaybackAccessToken: { signature: 'fixture', value: 'fixture' }
        });
        const stream = context.createStreamInfo('fixture', '');
        stream.Encodings = ['#EXTM3U', videoAttributes, video, audioAttributes, audio].join('\n');
        context.setStreamInfoUrls(stream, stream.Encodings);

        const result = await context.onFoundAd(stream, '#EXTM3U', false, async url => {
            if (url === backup) return new Response(media);
            assert.equal(new URL(url).hostname, 'usher.ttvnw.net');
            return new Response(['#EXTM3U', videoAttributes, backup].join('\n'));
        }, video, stream.Urls.get(video));

        assert.equal(result, media);
        assert.deepEqual(stream.BackupEncodings.split('\n').map(line => line.trimEnd()),
            ['#EXTM3U', videoAttributes, backup, audioAttributes, audio]);
    });

    test('synthetic resilience: replaced worker cannot reload the active player in ' + file, () => {
        const reloads = [];
        class MockWorker extends EventTarget {}
        class MockURL extends URL {
            static revokeObjectURL() {}
        }
        const context = createScriptContext(readScript(file), {
            window: { Worker: MockWorker }, URL: MockURL,
            console: { log() {}, error() {} },
            twitchWorkers: [], workerStringConflicts: [], workerStringAllow: [], workerStringReinsert: []
        });
        context.getWasmWorkerJs = () => 'hookWorkerFetch';
        context.reloadTwitchPlayer = (...args) => reloads.push(args);
        context.hookWindowWorker();

        const previous = new context.window.Worker('blob:https://www.twitch.tv/previous');
        const current = new context.window.Worker('blob:https://www.twitch.tv/current');
        const reload = () => new MessageEvent('message', { data: { key: 'UboReloadPlayer', kind: 'early' } });
        previous.dispatchEvent(reload());
        previous.dispatchEvent(new Event('error'));
        assert.deepEqual(reloads, []);

        current.dispatchEvent(reload());
        current.dispatchEvent(new Event('error'));
        current.dispatchEvent(new Event('error'));
        assert.deepEqual(reloads, [[false, 'early'], [false]]);
    });
    test('synthetic resilience: backup merge handles regex metacharacters in playlist URLs in ' + file, async () => {
        const original = 'https://cdn.invalid/original.m3u8';
        const backup = 'https://cdn.invalid/variant(a).m3u8';
        const videoAttributes = '#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=1280x720,CODECS="hvc1.1.6.L93.B0"';
        const backupAttributes = '#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=1280x720,CODECS="avc1.4d401f"';
        const media = '#EXTM3U\n#EXTINF:2,\nhttps://cdn.invalid/segment.ts\n';
        const context = createScriptContext(readScript(file), {
            URL, console: { log() {}, error() {} }, postMessage() {}
        });
        context.getAccessToken = async () => Response.json({
            streamPlaybackAccessToken: { signature: 'fixture', value: 'fixture' }
        });
        const stream = context.createStreamInfo('fixture', '');
        stream.Encodings = ['#EXTM3U', videoAttributes, original].join('\n');
        context.setStreamInfoUrls(stream, stream.Encodings);

        const result = await context.onFoundAd(stream, '#EXTM3U', false, async url => {
            if (url === backup) return new Response(media);
            assert.equal(new URL(url).hostname, 'usher.ttvnw.net');
            return new Response(['#EXTM3U', backupAttributes, backup].join('\n'));
        }, original, stream.Urls.get(original));

        assert.equal(result, media);
        assert.ok(stream.BackupEncodings, 'backup playlist should be selected');
        assert.ok(stream.BackupEncodings.includes(backup), 'backup variant URL should be retained');
        assert.ok(stream.BackupEncodings.includes('CODECS="avc1.4d401f"'),
            'matching STREAM-INF attributes should be found and used');
    });

}

for (const file of files) {
    test('synthetic resilience: worker values survive serialization in ' + file, () => {
        const vm = require('node:vm');
        const acorn = require('acorn');
        const { scriptNodes } = require('./scripts');
        const source = readScript(file), nodes = scriptNodes(source);
        const template = nodes.find(node => node.type === 'VariableDeclarator' && node.id.name === 'newBlobStr').init;
        const context = createScriptContext(source, { console, URL, twitchBlobUrl: 'blob:https://www.twitch.tv/fixture' }, nodes);
        const values = { OPT_FORCE_ACCESS_TOKEN_PLAYER_TYPE: "pop'out\\\n", gql_device_id: "id'\\", AuthorizationHeader: "OAuth 'test", ClientIntegrityHeader: 'test\nvalue' };
        Object.assign(context, values);
        const worker = vm.runInContext(source.slice(template.start, template.end), context);
        acorn.parse(worker, { ecmaVersion: 2022 });
        for (const [name, value] of Object.entries(values)) {
            const match = new RegExp('^\\s*' + name + ' = (.*);$', 'm').exec(worker.slice(worker.indexOf('declareOptions(self);')));
            assert.ok(match, name);
            assert.equal(vm.runInNewContext(match[1]), value);
        }
    });
}

for (const file of files) {
    test('synthetic resilience: selects and reuses the last backup through the shipped playlist flow in ' + file, async () => {
        const original = 'https://cdn.invalid/original.m3u8';
        const attributes = '#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=1280x720';
        const clean = '#EXTM3U\n#EXTINF:2,live\nhttps://cdn.invalid/live.ts\n';
        const marked = '#EXTM3U\n#EXT-X-DATERANGE:CLASS="twitch-stitched-ad"\n#EXTINF:2,ad\nhttps://cdn.invalid/ad.ts\n';
        const attempts = [];
        const reloads = [];
        const pendingFetchRequests = new Map();
        const context = createScriptContext(readScript(file), {
            URL, console: { log() {}, error() {} }, pendingFetchRequests,
            fetch: async () => new Response(),
            gql_device_id: 'fixture', AuthorizationHeader: '', ClientIntegrityHeader: '',
            postMessage(message) {
                if (message.key === 'UboReloadPlayer') reloads.push(message);
                if (message.key !== 'FetchRequest') return;
                const request = message.value;
                assert.equal(request.url, 'https://gql.twitch.tv/gql');
                const body = JSON.parse(request.options.body);
                assert.equal(body.variables.login, 'fixture');
                const type = body.variables.playerType;
                attempts.push(type);
                const pending = pendingFetchRequests.get(request.id);
                clearTimeout(pending.timeoutId);
                pendingFetchRequests.delete(request.id);
                pending.resolve(Response.json({
                    data: { streamPlaybackAccessToken: { signature: 'fixture', value: type } }
                }));
            }
        });
        const stream = context.createStreamInfo('fixture', '');
        stream.Encodings = ['#EXTM3U', attributes, original].join('\n');
        context.setStreamInfoUrls(stream, stream.Encodings);
        const selected = 'https://cdn.invalid/embed.m3u8';
        const masters = [];
        const fetchPlaylist = async url => {
            const parsed = new URL(url);
            if (parsed.hostname === 'usher.ttvnw.net') {
                assert.match(parsed.pathname, /\/channel\/hls\/fixture\.m3u8$/);
                assert.equal(parsed.searchParams.get('sig'), 'fixture');
                const type = parsed.searchParams.get('token');
                masters.push(type);
                return new Response(['#EXTM3U', attributes, 'https://cdn.invalid/' + type + '.m3u8'].join('\n'));
            }
            return new Response(url === selected ? clean : marked);
        };

        assert.equal(await context.processM3U8(original, marked, fetchPlaylist), clean);
        assert.deepEqual(attempts, ['popout', 'mobile_web', 'embed']);
        assert.deepEqual(masters, attempts);
        assert.equal(context.StreamInfosByUrl[selected], stream);
        assert.equal(stream.Urls.get(selected).Resolution, '1280x720');
        assert.equal(stream.BackupEncodings.trimEnd().split('\n').at(-1), selected);
        assert.equal(await context.processM3U8(original, marked, fetchPlaylist), clean);
        assert.deepEqual(attempts, ['popout', 'mobile_web', 'embed']);
        assert.deepEqual(masters, attempts);
        assert.equal(reloads.length, 1);
    });
}
