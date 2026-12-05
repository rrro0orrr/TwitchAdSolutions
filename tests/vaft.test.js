const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const acorn = require('acorn');
const { readScript, createScriptContext, scriptNodes } = require('./scripts');

const files = ['vaft/vaft.user.js', 'vaft/vaft-ublock-origin.js'];
const clean = '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:100\n#EXTINF:2.000,live\nhttps://fixture.invalid/live.ts\n';

function registerStream(context, values = {}) {
    const url = 'https://fixture.invalid/native.m3u8';
    const stream = context.createStreamInfo('fixture', '', '');
    Object.assign(stream, values);
    stream.Urls[url] = { Resolution: '1920x1080', FrameRate: 60, Codecs: 'avc1.4d4028' };
    context.StreamInfosByUrl[url] = stream;
    context.StreamInfos.fixture = stream;
    context.ActiveStreamInfo = stream;
    return { url, stream };
}

function harness(file, bindings = {}) {
    const messages = [];
    const context = createScriptContext(readScript(file), {
        console: { log() {}, error() {} }, URL, Request, Response, Headers, Blob,
        AbortController, DOMException, Uint8Array, atob, setTimeout, clearTimeout,
        postMessage: message => messages.push(message),
        ...bindings
    });
    return { context, messages };
}

function recoveryHarness(file) {
    let now = 100000, timerId = 0;
    const timers = new Map(), storage = new Map(), session = new Map(), pageRefreshes = [], reloads = [], listeners = new Map();
    const window = { location: { href: 'https://www.twitch.tv/fixture', reload: () => pageRefreshes.push(now) } };
    const { context } = harness(file, {
        window, Date: class extends Date { static now() { return now; } },
        setTimeout(callback, delay) { timers.set(++timerId, { callback, at: now + delay }); return timerId; },
        clearTimeout(id) { timers.delete(id); },
        localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
        document: {
            pictureInPictureElement: null,
            addEventListener(name, listener) { listeners.set(name, listener); },
            removeEventListener(name) { listeners.delete(name); }
        },
        sessionStorage: { getItem: key => session.get(key) ?? null, setItem: (key, value) => session.set(key, value) },
        playerBufferState: { userPauseIntent: false }, localStorageHookFailed: false,
        iosSoftReload: false, playerForMonitoringBuffering: null
    });
    const makePlayer = () => {
        const video = { currentTime: 10, readyState: 2, muted: true, paused: false, ended: false, buffered: { length: 0 } };
        return { video, core: {}, plays: 0, getHTMLVideoElement: () => video, isPaused: () => video.paused,
            pause() { video.paused = true; }, play() { this.plays++; video.paused = false; return Promise.resolve(); } };
    };
    const current = { player: makePlayer(), state: { props: { content: { type: 'live' } }, setSrc: options => reloads.push(options) } };
    context.getPlayerAndState = () => current;
    context.postTwitchWorkerMessage = () => {};
    context.startDriftCorrection = () => {};
    function advance(ms, runTimers = true) {
        const until = now + ms;
        while (runTimers) {
            const next = [...timers].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
            if (!next) break;
            now = next[1].at;
            timers.delete(next[0]);
            next[1].callback();
        }
        now = until;
    }
    return { context, current, makePlayer, advance, storage, session, pageRefreshes, reloads, window, listeners };
}

function monitorHarness(file, hasPlayed = true) {
    const h = recoveryHarness(file);
    Object.assign(h.context, {
        isActivelyStrippingAds: false, DisablePostBreakWedge: true,
        hideTwitchAdOverlays() {}, updateAdblockBanner() {}
    });
    Object.assign(h.context.playerBufferState, {
        lastFixTime: 0, lastBackupSwitchAt: 0, lastReloadAt: 0,
        gapJumpLastPosition: -1, gapJumpStuckTicks: 0
    });
    Object.assign(h.current.player, {
        getState: () => 'Playing', getBufferDuration: () => 30
    });
    h.current.player.core.state = {
        position: 10, bufferedPosition: 40,
        path: 'https://usher.ttvnw.net/api/v2/channel/hls/fixture.m3u8?token=fixture'
    };
    h.videoEvents = new Map();
    Object.assign(h.current.player.video, {
        readyState: 4, networkState: 1, seeking: false,
        addEventListener(name, callback) { h.videoEvents.set(name, callback); }, buffered: { length: 1, start: () => 0, end: () => 40 }
    });
    h.current.state.setSrc = options => {
        h.reloads.push(options);
        h.current.player.video.buffered = { length: 0 };
        h.current.player.video.readyState = 1;
    };
    h.context.monitorPlayerBuffering();
    if (hasPlayed) h.current.player.video.currentTime++;
    h.advance(600);
    return h;
}

for (const file of files) {
    test('synthetic resilience: ' + file + ' stops background-freeze recovery when an ad break starts', () => {
        const h = recoveryHarness(file);
        h.context.doTwitchPlayerTask(false, true, 'background-freeze');
        assert.equal(h.reloads.length, 1, 'background freeze did not start recovery');
        h.context.playerBufferState.inAdBreak = true;
        h.advance(150);
        assert.equal(h.context.doTwitchPlayerTask.recovery, null, 'background recovery stayed active after ad-break recovery took over');
        assert.equal(h.reloads.length, 1, 'background recovery retried during the ad break');
    });

    test('synthetic resilience: ' + file + ' pause ownership clears a Twitch pause while its logical player is playing', () => {
        const h = monitorHarness(file);
        h.current.player.isPaused = () => false;
        h.current.player.core.paused = false;
        h.current.player.video.paused = true;
        h.videoEvents.get('pause')();
        assert.equal(h.context.playerBufferState.userPauseIntent, true, 'allow logical state to settle first');
        h.advance(350);
        assert.equal(h.context.playerBufferState.userPauseIntent, false, 'inferred pause intent blocked a playing logical player');
        h.context.doTwitchPlayerTask(false, true, 'early');
        assert.equal(h.reloads.length, 1);
        h.context.doTwitchPlayerTask.recovery.cancel();
    });

    test('synthetic resilience: ' + file + ' preserves trusted input when clearing prior pause intent', () => {
        const h = monitorHarness(file);
        const video = h.current.player.video;
        h.listeners.get('keydown')({ isTrusted: true, type: 'keydown', code: 'KeyK', target: { tagName: 'BODY' } });
        h.context.playerBufferState.userPauseIntent = true;
        h.context.playerBufferState.pauseIntentVideo = video;
        h.context.playerBufferState.pauseIntentSource = 'inferred';
        video.paused = false;
        h.videoEvents.get('play')();
        assert.ok(h.context.playerBufferState.pauseInputAt > 0, 'clearing intent erased a newer trusted input');
        video.paused = true;
        h.videoEvents.get('pause')();
        assert.equal(h.context.playerBufferState.pauseIntentSource, 'input');
    });

    test('synthetic resilience: ' + file + ' accepts recent trusted input after video replacement', () => {
        const h = monitorHarness(file);
        h.listeners.get('keydown')({ isTrusted: true, type: 'keydown', code: 'KeyK', target: { tagName: 'BODY' } });
        const video = { ...h.current.player.video, paused: true, __tasIntentHooked: false,
            addEventListener(name, callback) { h.videoEvents.set(name, callback); } };
        h.current.player.video = video;
        h.current.player.getHTMLVideoElement = () => video;
        h.context.monitorPlayerBuffering();
        h.videoEvents.get('pause')();
        assert.equal(h.context.playerBufferState.userPauseIntent, true);
        assert.equal(h.context.playerBufferState.pauseIntentSource, 'input');
        assert.equal(h.context.playerBufferState.pauseInputAt, 0, 'accepted input cue should be consumed');
    });

    for (const event of ['pause', 'play']) {
        test('synthetic resilience: ' + file + ' pause ownership ignores replaced-video ' + event, () => {
            const h = monitorHarness(file);
            const oldHandler = h.videoEvents.get(event);
            const video = { ...h.current.player.video, __tasIntentHooked: false };
            h.current.player.video = video;
            h.current.player.getHTMLVideoElement = () => video;
            h.context.monitorPlayerBuffering();
            h.context.playerBufferState.userPauseIntent = event === 'play';
            oldHandler();
            assert.equal(h.context.playerBufferState.userPauseIntent, event === 'play', 'obsolete video changed active pause intent');
        });
    }

    for (const source of ['pointer', 'keyboard', 'logical']) {
        test('synthetic resilience: ' + file + ' pause ownership preserves deliberate ' + source + ' pause', () => {
            const h = monitorHarness(file);
            h.current.player.isPaused = () => source === 'logical';
            h.current.player.core.paused = source === 'logical';
            if (source !== 'logical') {
                const event = source === 'pointer' ? { type: 'pointerdown', button: 0, target: { tagName: 'VIDEO' } }
                    : { type: 'keydown', code: 'KeyK', target: { tagName: 'BODY' } };
                h.listeners.get(event.type)({ isTrusted: true, ...event });
                h.context.playerBufferState.weJustPaused = h.context.Date.now();
            }
            h.current.player.video.paused = true;
            h.videoEvents.get('pause')();
            h.advance(4000);
            assert.equal(h.context.playerBufferState.userPauseIntent, true);
            h.context.doTwitchPlayerTask(false, true, 'early');
            assert.equal(h.reloads.length, 0);
            h.videoEvents.get('play')();
            assert.equal(h.context.playerBufferState.userPauseIntent, false);
        });
    }

    test('synthetic resilience: ' + file + ' reconciles a late logical resume and does not treat typing as pause input', () => {
        const h = monitorHarness(file);
        h.current.player.isPaused = () => true;
        h.current.player.video.paused = true;
        h.listeners.get('keydown')({ isTrusted: true, type: 'keydown', code: 'Space', target: { tagName: 'INPUT' } });
        h.videoEvents.get('pause')();
        h.advance(350);
        assert.equal(h.context.playerBufferState.userPauseIntent, true);
        h.current.player.isPaused = () => false;
        h.context.monitorPlayerBuffering();
        assert.equal(h.context.playerBufferState.userPauseIntent, false);
    });

    test('synthetic resilience: ' + file + ' does not refresh when an ad begins during the pending refresh', () => {
        const h = recoveryHarness(file);
        h.context.document.hidden = true;
        h.context.doTwitchPlayerTask(false, true, 'background-freeze');
        h.advance(12500);
        assert.equal(h.reloads.length, 2);
        assert.notEqual(h.context.doTwitchPlayerTask.pageRefreshTimer, null);
        h.context.playerBufferState.inAdBreak = true;
        h.advance(3000);
        assert.deepEqual(h.pageRefreshes, []);
    });

    test('synthetic resilience: ' + file + ' opt-in page fallback waits for both failures and another stalled window', () => {
        const h = recoveryHarness(file);
        h.storage.set('twitchAdSolutions_pageRefreshFallback', 'true');
        h.context.doTwitchPlayerTask(false, true, 'early');
        h.advance(6000);
        assert.equal(h.reloads.length, 2);
        assert.equal(h.pageRefreshes.length, 0);
        h.advance(8999);
        assert.equal(h.pageRefreshes.length, 0);
        h.advance(1);
        assert.equal(h.pageRefreshes.length, 1, 'page fallback did not refresh after exhausted recovery');
        assert.equal(h.session.get('twitchAdSolutions_lastPageRefreshAt'), '115000');
    });

    for (const outcome of ['progress', 'exception']) {
        test('synthetic resilience: ' + file + ' page fallback excludes recovery outcome ' + outcome, () => {
            const h = recoveryHarness(file);
            h.storage.set('twitchAdSolutions_pageRefreshFallback', 'true');
            if (outcome === 'exception') h.current.state.setSrc = () => { throw new Error('fixture failure'); };
            h.context.doTwitchPlayerTask(false, true, 'early');
            h.advance(300);
            if (outcome === 'progress') h.current.player.video.currentTime++;
            h.advance(20000);
            assert.equal(h.pageRefreshes.length, 0);
        });
    }

    test('synthetic resilience: ' + file + ' page fallback is disabled by default', () => {
        const h = recoveryHarness(file);
        h.context.doTwitchPlayerTask(false, true, 'early');
        h.advance(20000);
        assert.equal(h.pageRefreshes.length, 0);
        assert.equal(h.session.size, 0);
    });

    test('synthetic resilience: ' + file + ' page fallback cooldown survives a new document and expires after five minutes', () => {
        const h = recoveryHarness(file);
        h.storage.set('twitchAdSolutions_pageRefreshFallback', 'true');
        h.session.set('twitchAdSolutions_lastPageRefreshAt', '90000');
        h.context.doTwitchPlayerTask(false, true, 'early');
        h.advance(16000);
        assert.equal(h.pageRefreshes.length, 0);
        assert.equal(h.session.get('twitchAdSolutions_lastPageRefreshAt'), '90000');
        h.advance(300000);
        h.context.doTwitchPlayerTask(false, true, 'early');
        h.advance(16000);
        assert.equal(h.pageRefreshes.length, 1);
        const nextDocument = recoveryHarness(file);
        nextDocument.storage.set('twitchAdSolutions_pageRefreshFallback', 'true');
        nextDocument.session.set('twitchAdSolutions_lastPageRefreshAt', h.session.get('twitchAdSolutions_lastPageRefreshAt'));
        nextDocument.advance(Number(h.session.get('twitchAdSolutions_lastPageRefreshAt')) - 100000 + 1000);
        nextDocument.context.doTwitchPlayerTask(false, true, 'early');
        nextDocument.advance(16000);
        assert.equal(nextDocument.pageRefreshes.length, 0, 'new document bypassed the persisted cooldown');
    });

    for (const guard of ['progress', 'user-pause', 'paused', 'seek', 'ended', 'pip', 'navigation', 'replacement', 'disabled', 'vod', 'storage', 'malformed', 'new-recovery']) {
        test('synthetic resilience: ' + file + ' page fallback cancels for ' + guard, () => {
            const h = recoveryHarness(file);
            h.storage.set('twitchAdSolutions_pageRefreshFallback', 'true');
            h.context.doTwitchPlayerTask(false, true, 'early');
            h.advance(12500);
            if (guard === 'progress') h.current.player.video.currentTime++;
            if (guard === 'user-pause') h.context.playerBufferState.userPauseIntent = true;
            if (guard === 'paused') h.current.player.isPaused = () => true;
            if (guard === 'seek') h.current.player.video.seeking = true;
            if (guard === 'ended') h.current.player.video.ended = true;
            if (guard === 'pip') h.context.document.pictureInPictureElement = h.current.player.video;
            if (guard === 'navigation') h.window.location.href += '/other';
            if (guard === 'replacement') h.current.player = h.makePlayer();
            if (guard === 'disabled') h.storage.set('twitchAdSolutions_pageRefreshFallback', 'false');
            if (guard === 'vod') h.current.state.props.content.type = 'vod';
            if (guard === 'storage') h.context.sessionStorage.setItem = () => { throw new Error('denied'); };
            if (guard === 'malformed') h.session.set('twitchAdSolutions_lastPageRefreshAt', 'bad');
            if (guard === 'new-recovery') h.context.doTwitchPlayerTask(false, true, 'early');
            h.advance(3000);
            assert.equal(h.pageRefreshes.length, 0);
            h.context.doTwitchPlayerTask.recovery?.cancel();
        });
    }

    for (const layout of ['empty', 'edge', 'gap']) {
        test('synthetic resilience: ' + file + ' fast depleted-buffer recovery for ' + layout, () => {
            const h = monitorHarness(file);
            h.context.playerBufferState.inAdBreak = true;
            h.advance(600);
            h.context.playerBufferState.inAdBreak = false;
            const video = h.current.player.video;
            video.readyState = 2;
            video.buffered = layout === 'empty' ? { length: 0 } : layout === 'gap'
                ? { length: 1, start: () => video.currentTime + 5, end: () => video.currentTime + 15 }
                : { length: 1, start: () => 0, end: () => video.currentTime + 0.001 };
            if (layout === 'gap') {
                // A buffered range ahead: seek over the hole once instead of reloading. This fixture
                // keeps the range ahead of the playhead, so it stays frozen and the reload must follow.
                const frozenAt = video.currentTime;
                h.advance(3000);
                assert.equal(h.reloads.length, 0, 'a buffered gap ahead must be seeked, not reloaded');
                assert.ok(video.currentTime >= frozenAt + 5, 'frozen playhead did not seek over the buffered gap');
                const seekedTo = video.currentTime;
                h.advance(4200);
                assert.equal(video.currentTime, seekedTo, 'only one gap seek per frozen run');
                assert.equal(h.reloads.length, 1, 'still frozen after the gap seek: hard reload must follow');
                h.context.doTwitchPlayerTask.recovery.cancel();
                return;
            }
            h.advance(3000);
            assert.equal(h.reloads.length, 0, 'must allow the full three-second observation window');
            h.advance(1200);
            assert.equal(h.reloads.length, 1, 'depleted buffer did not recover within four seconds plus monitor cadence');
            h.context.doTwitchPlayerTask.recovery.cancel();
        });
    }

    test('synthetic resilience: ' + file + ' retains the longer watchdog for usable buffered media', () => {
        const h = monitorHarness(file);
        h.context.playerBufferState.inAdBreak = true;
        h.advance(600);
        h.context.playerBufferState.inAdBreak = false;
        h.current.player.video.readyState = 2;
        h.advance(7000);
        assert.equal(h.reloads.length, 0);
        h.advance(2400);
        assert.equal(h.reloads.length, 1);
        h.context.doTwitchPlayerTask.recovery.cancel();
    });

    test('synthetic resilience: ' + file + ' starts a required reset despite stale paused internals', () => {
        const h = recoveryHarness(file);
        h.current.player.video.paused = true;
        h.current.player.isPaused = () => false;
        h.current.player.core.paused = true;
        h.context.doTwitchPlayerTask(false, true, 'early');
        assert.equal(h.reloads.length, 1, 'stale paused internals blocked the required reset');
        h.context.doTwitchPlayerTask.recovery.cancel();
    });

    test('synthetic resilience: ' + file + ' recovers an involuntarily paused post-ad video', () => {
        const h = monitorHarness(file);
        h.context.playerBufferState.inAdBreak = true;
        h.advance(600);
        h.context.playerBufferState.inAdBreak = false;
        Object.assign(h.current.player.video, { paused: true, readyState: 2, networkState: 2,
            buffered: { length: 1, start: () => 0, end: () => h.current.player.video.currentTime + 0.001 } });
        h.current.player.isPaused = () => false;
        h.current.player.core.paused = true;
        h.advance(9000);
        assert.equal(h.reloads.length, 1, 'native pause mismatch suppressed the post-ad watchdog');
        h.context.doTwitchPlayerTask.recovery.cancel();
    });

    test('synthetic resilience: ' + file + ' keeps retries bounded when play leaves the video paused', async () => {
        const h = recoveryHarness(file);
        h.context.doTwitchPlayerTask(false, true, 'early');
        h.current.player.video.paused = true;
        h.current.player.core.paused = true;
        h.current.player.isPaused = () => false;
        h.current.player.play = () => Promise.resolve();
        h.advance(13000);
        assert.equal(h.reloads.length, 2, 'paused internals cancelled recovery before its retry');
        assert.equal(await h.context.doTwitchPlayerTask.latestRecovery.promise, false);
    });

    test('synthetic resilience: ' + file + ' preserves a wrapper-confirmed pause without an intent event', () => {
        const h = recoveryHarness(file);
        h.current.player.video.paused = true;
        h.current.player.core.paused = true;
        h.context.doTwitchPlayerTask(false, true, 'early');
        assert.equal(h.reloads.length, 0);
        assert.equal(h.current.player.plays, 0);
    });

    test('synthetic resilience: ' + file + ' required reset still respects explicit user pause', () => {
        const h = recoveryHarness(file);
        h.window.__tasDiagnostics = { startedAt: 100000, current: {}, events: [], render() {} };
        h.context.playerBufferState.userPauseIntent = true;
        h.current.player.core.paused = true;
        h.context.doTwitchPlayerTask(false, true, 'early');
        assert.equal(h.reloads.length, 0);
        assert.equal(h.current.player.plays, 0);
        assert.equal(h.window.__tasDiagnostics.events.at(-1).reason, 'user-pause');
        assert.equal(h.window.__tasDiagnostics.current.recoveryOutcome, 'blocked-user-pause');
    });

    for (const replacementAt of ['before-end', 'at-end', 'after-end']) {
        test('synthetic resilience: ' + file + ' preserves post-ad recovery across replacement ' + replacementAt, () => {
            const h = monitorHarness(file);
            h.context.playerBufferState.inAdBreak = true;
            h.advance(600);
            const replace = () => {
                h.current.player.video = { ...h.current.player.video, currentTime: 0, readyState: 1, buffered: { length: 0 } };
                h.current.player.getHTMLVideoElement = () => h.current.player.video;
            };
            if (replacementAt === 'before-end') { replace(); h.advance(600); }
            h.context.playerBufferState.inAdBreak = false;
            if (replacementAt === 'at-end') replace();
            h.advance(600);
            const deadline = h.context.playerBufferState.adPlaybackWatch.postBreakUntil;
            if (replacementAt === 'after-end') replace();
            h.advance(4800);
            assert.equal(h.reloads.length, 1, 'replacement lost the post-ad recovery context');
            assert.equal(h.context.playerBufferState.adPlaybackWatch.postBreakUntil, deadline, 'replacement extended the watch');
            h.advance(15000);
            replace();
            h.advance(60000);
            // vaft 68.5.43: after both attempts time out, up to two more recoveries run 10 s apart.
            const settled = h.reloads.length;
            assert.ok(settled > 2 && settled <= 6, 'retries after a failed recovery are bounded: ' + settled);
            replace();
            h.advance(120000);
            assert.equal(h.reloads.length, settled, 'replacement re-armed an exhausted recovery');
        });
    }

    test('synthetic resilience: ' + file + ' keeps active recovery on time when page timers are throttled', async () => {
        const h = monitorHarness(file);
        h.context.document.hidden = true;
        h.context.playerBufferState.inAdBreak = true;
        let ticker;
        h.context.backgroundFreezeState = { thresholdMs: 15000 };
        h.context.unhookedWorker = class { constructor() { ticker = this; } };
        h.context.startBackgroundFreezeWatchdog();
        const recovery = h.context.doTwitchPlayerTask(false, true, 'early');
        for (let tick = 1; tick <= 6; tick++) {
            h.advance(2000, false);
            ticker.onmessage();
            assert.equal(h.reloads.length, tick >= 3 ? 2 : 1, 'worker ticks keep the six-second retry deadline');
        }
        assert.equal(h.context.doTwitchPlayerTask.recovery, null);
        assert.equal(await recovery, false);
        for (let tick = 1; tick <= 5; tick++) {
            h.advance(2000, false);
            ticker.onmessage();
            assert.equal(h.reloads.length, tick === 5 ? 3 : 2, 'worker ticks keep the ten-second fresh-session retry deadline');
        }
        h.context.doTwitchPlayerTask.recovery.cancel();
    });

    test('synthetic resilience: ' + file + ' exports observed recovery outcomes and safe playback state', async () => {
        const h = recoveryHarness(file);
        h.window.__tasDiagnostics = { script: 'vaft', version: 'fixture', startedAt: 100000,
            current: {}, events: [], render() {} };
        h.context.isActivelyStrippingAds = false;
        h.current.player.core.state = { path: 'https://private.invalid/token=secret' };
        h.current.player.video.networkState = 2;
        h.current.player.video.error = { code: 3, message: 'secret media error' };
        const recovery = h.context.doTwitchPlayerTask(false, true, 'early');
        h.advance(13000);
        assert.equal(await recovery, false);
        const report = h.context.getTASDiagnostics();
        assert.equal(report.events.filter(event => event.event === 'reload-start').length, 2);
        assert.deepEqual(JSON.parse(JSON.stringify(report.events.at(-1))), {
            atMs: 12000, event: 'recovery-finished', success: false, reason: 'timeout', attempt: 2
        });
        assert.equal(report.playback.available, true);
        assert.equal(report.playback.recoveryActive, false);
        assert.equal(report.playback.networkState, 2);
        assert.equal(report.playback.mediaErrorCode, 3);
        assert.ok(!JSON.stringify(report).includes('secret'));
        assert.ok(!JSON.stringify(report).includes('private.invalid'));
    });

    test('synthetic resilience: ' + file + ' recovers a depleted frozen video after the ad ends', () => {
        const h = monitorHarness(file);
        h.context.playerBufferState.inAdBreak = true;
        h.current.player.video.readyState = 1;
        h.current.player.video.buffered = { length: 0 };
        h.advance(600);
        h.context.playerBufferState.inAdBreak = false;
        h.context.playerBufferState.lastBackupSwitchAt = 101200;
        h.advance(15000);
        assert.equal(h.reloads.length, 1, 'post-ad depleted freeze never requested recovery');
        h.advance(60000);
        const settled = h.reloads.length;
        assert.ok(settled > 2 && settled <= 6, 'retries after a failed post-ad recovery are bounded: ' + settled);
        h.advance(120000);
        assert.equal(h.reloads.length, settled, 'recovery stops after the bounded retries');
    });

    test('synthetic resilience: ' + file + ' post-ad freeze watch respects pause, seek, progress and navigation', () => {
        for (const reason of ['pause', 'intent', 'seek', 'progress', 'channel', 'startup']) {
            const h = monitorHarness(file, reason !== 'startup');
            h.context.playerBufferState.inAdBreak = true;
            h.advance(600);
            h.context.playerBufferState.inAdBreak = false;
            h.current.player.video.readyState = 1;
            if (reason === 'pause') h.current.player.video.paused = true;
            if (reason === 'intent') h.context.playerBufferState.userPauseIntent = true;
            if (reason === 'seek') h.current.player.video.seeking = true;
            if (reason === 'channel') h.window.location.href = 'https://www.twitch.tv/other';
            for (let i = 0; i < 100; i++) {
                if (reason === 'progress') h.current.player.video.currentTime += 0.5;
                h.advance(600);
            }
            assert.equal(h.reloads.length, 0, reason);
        }
    });

    test('synthetic resilience: ' + file + ' recovers a frozen ad backup without stripped segments or buffer gaps', async () => {
        for (const readyState of [2, 4]) {
            const h = monitorHarness(file);
            h.context.playerBufferState.inAdBreak = true;
            h.current.player.video.readyState = readyState;
            h.advance(7800);
            assert.equal(h.reloads.length, 0, 'short stalls do not reload');
            h.advance(1200);
            assert.equal(h.reloads.length, 1, 'frozen playhead triggers recovery, readyState=' + readyState);
            assert.equal(h.reloads[0].isNewMediaPlayerInstance, true);
            assert.equal(h.reloads[0].refreshAccessToken, true);
            h.advance(13000);
            assert.equal(h.reloads.length, 2, 'the first recovery stops after two attempts');
            assert.equal(await h.context.doTwitchPlayerTask.latestRecovery.promise, false);
            h.advance(8000);
            assert.equal(h.reloads.length, 2, 'no retry before 10 s without progress');
            h.advance(120000);
            assert.equal(h.reloads.length, 6, 'two bounded retries after the failed recovery, then stop');
            assert.equal(await h.context.doTwitchPlayerTask.latestRecovery.promise, false);
        }
    });

    test('synthetic resilience: ' + file + ' gives ad switches and reloads grace before frozen-playhead recovery', () => {
        for (const [field, delay] of [['lastBackupSwitchAt', 10000], ['lastReloadAt', 15000]]) {
            const h = monitorHarness(file);
            h.context.playerBufferState.inAdBreak = true;
            h.context.playerBufferState[field] = 100600;
            h.advance(delay + 7200);
            assert.equal(h.reloads.length, 0, field);
            h.advance(2400);
            assert.equal(h.reloads.length, 1, field);
            h.context.doTwitchPlayerTask.recovery.cancel();
        }
    });

    test('synthetic resilience: ' + file + ' does not wait out the switch grace for a frozen autoplay backup', () => {
        // User log (68.5.42): the 360p autoplay backup froze right after it was committed in
        // every break, and the reload only came 13 s later (10 s switch grace + 3 s stall).
        for (const [backup, expected] of [['autoplay', 1], ['site', 0], [null, 0]]) {
            const h = monitorHarness(file);
            h.context.playerBufferState.inAdBreak = true;
            h.context.playerBufferState.activeBackupPlayerType = backup;
            h.context.playerBufferState.lastBackupSwitchAt = 100600;
            h.current.player.video.readyState = 2;
            h.current.player.video.buffered = { length: 0 };
            h.advance(4200);
            assert.equal(h.reloads.length, expected, 'backup=' + backup);
            h.context.doTwitchPlayerTask.recovery?.cancel();
        }
    });

    test('synthetic resilience: ' + file + ' resumes a player left paused after recovery gave up mid-break', async () => {
        const h = monitorHarness(file);
        h.context.playerBufferState.inAdBreak = true;
        h.current.player.video.readyState = 2;
        h.current.player.video.buffered = { length: 0 };
        h.advance(4200);
        assert.equal(h.reloads.length, 1);
        h.advance(13000);
        assert.equal(h.reloads.length, 2);
        assert.equal(await h.context.doTwitchPlayerTask.latestRecovery.promise, false);
        // Recovery left the player paused (not by the user): the retry resumes it.
        let plays = 0;
        h.current.player.isPaused = () => true;
        h.current.player.video.paused = true;
        h.current.player.play = () => { plays++; return Promise.resolve(); };
        h.advance(11000);
        assert.equal(plays, 1, 'paused player was not resumed after recovery stopped');
        h.context.playerBufferState.userPauseIntent = true;
        h.advance(60000);
        assert.equal(plays, 1, 'a user pause is respected');
    });

    test('synthetic resilience: ' + file + ' retries a failed recovery on a fresh stream session', () => {
        const h = monitorHarness(file);
        const sent = [];
        h.context.postTwitchWorkerMessage = key => sent.push(key);
        const discards = () => sent.filter(key => key === 'DiscardStreamSession').length;
        h.context.playerBufferState.inAdBreak = true;
        h.current.player.video.readyState = 2;
        h.current.player.video.buffered = { length: 0 };
        h.advance(4200);
        h.advance(13000);
        assert.equal(h.reloads.length, 2);
        assert.equal(discards(), 0, 'the first recovery keeps the cached session');
        h.advance(11000);
        assert.equal(h.reloads.length, 3);
        assert.equal(discards(), 1, 'the retry repeated the same reload on the cached session');
        assert.ok(sent.indexOf('DiscardStreamSession') < sent.lastIndexOf('TriggeredPlayerReload'), 'requested before the reload');
        h.advance(120000);
        assert.equal(discards(), 2, 'one request per bounded retry');
    });

    test('synthetic resilience: ' + file + ' re-arms ad stall recovery only after playback resumes beyond reload grace', () => {
        const h = monitorHarness(file);
        h.context.playerBufferState.inAdBreak = true;
        h.advance(9000);
        h.context.doTwitchPlayerTask.recovery.cancel();
        h.advance(16000);
        assert.equal(h.reloads.length, 1);
        h.current.player.video.currentTime++;
        h.current.player.video.readyState = 4;
        h.advance(600);
        h.advance(9000);
        assert.equal(h.reloads.length, 2);
        h.context.doTwitchPlayerTask.recovery.cancel();
    });

    test('synthetic resilience: ' + file + ' excludes paused, seeking, ended, VOD and moving playback from ad stall recovery', () => {
        for (const reason of ['pause', 'wrapper-pause', 'intent', 'seek', 'ended', 'vod', 'progress', 'outside-ad', 'replacement', 'channel', 'startup']) {
            const h = monitorHarness(file, reason !== 'startup');
            h.context.playerBufferState.inAdBreak = reason !== 'outside-ad';
            if (reason === 'pause') h.current.player.video.paused = true;
            if (reason === 'wrapper-pause') h.current.player.isPaused = () => true;
            if (reason === 'intent') h.context.playerBufferState.userPauseIntent = true;
            if (reason === 'seek') h.current.player.video.seeking = true;
            if (reason === 'ended') h.current.player.video.ended = true;
            if (reason === 'vod') h.current.state.props.content.type = 'video';
            if (reason === 'replacement') h.current.player.video = { ...h.current.player.video };
            if (reason === 'replacement') h.current.player.getHTMLVideoElement = () => h.current.player.video;
            if (reason === 'channel') h.window.location.href = 'https://www.twitch.tv/other';
            for (let tick = 0; tick < 40; tick++) {
                if (reason === 'progress') h.current.player.video.currentTime += 0.5;
                h.advance(600);
            }
            assert.equal(h.reloads.length, 0, reason);
        }
    });

    test('synthetic resilience: ' + file + ' keeps early reload budgets on sticky and backup-search paths', async () => {
        for (const sticky of [false, true]) {
            for (const [cacheSize, threshold, expected] of [[0, 3, 0], [3, 3, 1], [0, 0, 0]]) {
                const { context, messages } = harness(file);
                context.BackupPlayerTypes = [];
                context.PreferLowQualityBackup = false;
                context.EarlyReloadPollThreshold = threshold;
                const { url, stream } = registerStream(context, {
                    IsShowingAd: true, CsaiOnlyThisBreak: sticky,
                    RecoverySegmentsAt: Date.now(),
                    RecoverySegments: Array.from({ length: cacheSize }, (_, index) => ({
                        extinf: '#EXTINF:2.000,live', url: 'https://fixture.invalid/cached-' + index + '.ts'
                    }))
                });
                const ads = '#EXTM3U\n#EXT-X-DATERANGE:CLASS="twitch-stitched-ad",TYPE="MIDROLL"\n#EXT-X-MEDIA-SEQUENCE:100\n#EXTINF:2.000,ad\nhttps://fixture.invalid/stitched-ad.ts\n';
                for (let poll = 0; poll < 5; poll++) await context.processM3U8(url, ads, null);
                const reloads = messages.filter(message => message.key === 'ReloadPlayer');
                assert.equal(reloads.length, expected, 'sticky=' + sticky + ', cache=' + cacheSize + ', threshold=' + threshold);
                assert.equal(stream.EarlyReloadCount, expected);
                assert.ok(reloads.every(message => message.kind === 'early'));
            }
        }
    });

    test('synthetic resilience: ' + file + ' preserves post-ad actions for backups, stripping and cycle rescue', async () => {
        for (const [values, expected] of [
            [{}, null],
            [{ LastCommittedBackupPlayerType: 'autoplay' }, 'ReloadPlayer'],
            [{ NumStrippedAdSegments: 4 }, 'ReloadPlayer'],
            [{ NumStrippedAdSegments: 4, CycleRescuedThisBreak: true, TotalAllStrippedPolls: 2 }, 'PauseResumePlayer'],
            [{ NumStrippedAdSegments: 4, CycleRescuedThisBreak: true, TotalAllStrippedPolls: 3 }, 'ReloadPlayer']
        ]) {
            const { context, messages } = harness(file);
            const { url, stream } = registerStream(context, {
                IsShowingAd: true, HasConfirmedAdAttrs: true, CleanPlaylistCount: 2, ...values
            });
            await context.processM3U8(url, clean, null);
            const actions = messages.filter(message => ['ReloadPlayer', 'PauseResumePlayer'].includes(message.key));
            assert.deepEqual(actions.map(message => message.key), expected ? [expected] : []);
            if (expected === 'ReloadPlayer') assert.equal(actions[0].kind, 'early');
            assert.equal(stream.IsShowingAd, false);
            assert.equal(stream.PendingAdEndAt, 0);
            assert.equal(stream.LastCleanSignature, null);
        }
    });

    test('synthetic resilience: ' + file + ' honors post-ad buffer resets despite healthy playback signals', async () => {
        for (const stripped of [false, true]) {
            for (const ios of [false, true]) {
                const worker = harness(file);
                const { url } = registerStream(worker.context, {
                    IsShowingAd: true, HasConfirmedAdAttrs: true, CleanPlaylistCount: 2,
                    LastCommittedBackupPlayerType: stripped ? 'popout' : 'autoplay',
                    NumStrippedAdSegments: stripped ? 4 : 0
                });
                await worker.context.processM3U8(url, clean, null);
                const message = worker.messages.find(message => message.key === 'ReloadPlayer');
                assert.equal(message.kind, 'early');

                const h = recoveryHarness(file), skipped = [];
                h.context.iosSoftReload = ios;
                h.context.postTwitchWorkerMessage = key => skipped.push(key);
                Object.assign(h.current.player.video, { readyState: 4, seekable: { length: 1, end: () => 13 } });
                const pending = h.context.doTwitchPlayerTask(false, true, message.kind);
                assert.equal(h.reloads.length, 1);
                assert.equal(h.reloads[0].isNewMediaPlayerInstance, !ios);
                assert.equal(h.reloads[0].refreshAccessToken, true);
                assert.ok(!skipped.includes('ReloadSkipped'));
                h.context.doTwitchPlayerTask.recovery.cancel();
                assert.equal(await pending, false);
            }
        }
    });

    test('synthetic resilience: ' + file + ' still skips optional reloads when playback is near live', () => {
        for (const kind of [undefined, 'post-ad']) {
            const h = recoveryHarness(file), messages = [];
            h.context.postTwitchWorkerMessage = key => messages.push(key);
            Object.assign(h.current.player.video, { readyState: 4, seekable: { length: 1, end: () => 13 } });
            assert.equal(h.context.doTwitchPlayerTask(false, true, kind), undefined);
            assert.equal(h.reloads.length, 0);
            assert.deepEqual(messages, ['ReloadSkipped']);
        }
    });

    test('synthetic resilience: ' + file + ' upgrades a shared soft recovery before accepting playback progress', async () => {
        const h = recoveryHarness(file);
        const pending = h.context.doTwitchPlayerTask(false, true, 'post-ad');
        h.advance(150);
        h.current.player.video.currentTime++;
        assert.equal(h.context.doTwitchPlayerTask(false, true, 'early'), pending);
        h.advance(150);
        assert.equal(h.reloads.length, 2);
        assert.equal(h.reloads[0].refreshAccessToken, false);
        assert.equal(h.reloads[1].isNewMediaPlayerInstance, true);
        assert.equal(h.reloads[1].refreshAccessToken, true);
        h.advance(150);
        h.current.player.video.currentTime++;
        h.advance(150);
        assert.equal(await pending, true);
    });

    test('synthetic resilience: ' + file + ' permits only one late upgrade after two soft attempts', async () => {
        const h = recoveryHarness(file);
        const pending = h.context.doTwitchPlayerTask(false, true, 'post-ad');
        h.advance(6000);
        assert.equal(h.reloads.length, 2);
        for (let request = 0; request < 5; request++) {
            assert.equal(h.context.doTwitchPlayerTask(false, true, 'early'), pending);
        }
        h.advance(150);
        assert.equal(h.reloads.length, 3);
        assert.equal(h.reloads[2].isNewMediaPlayerInstance, true);
        h.advance(13000);
        assert.equal(await pending, false);
        assert.equal(h.reloads.length, 3);
    });

    test('synthetic resilience: ' + file + ' keeps iOS token refresh separate when upgrading recovery', async () => {
        const h = recoveryHarness(file);
        h.context.iosSoftReload = true;
        const pending = h.context.doTwitchPlayerTask(false, true, 'post-ad');
        h.context.doTwitchPlayerTask(false, true, 'early');
        h.advance(150);
        assert.equal(h.reloads[1].isNewMediaPlayerInstance, false);
        assert.equal(h.reloads[1].refreshAccessToken, true);
        h.context.doTwitchPlayerTask.recovery.cancel();
        assert.equal(await pending, false);
    });

    test('synthetic resilience: ' + file + ' rolls back its pre-mute after a failed reload', async () => {
        const h = recoveryHarness(file);
        h.current.player.video.muted = false;
        h.current.state.setSrc = () => { throw new Error('fixture setSrc failure'); };
        assert.equal(await h.context.doTwitchPlayerTask(false, true, 'early'), false);
        assert.equal(h.current.player.video.muted, false);
        assert.equal(h.listeners.size, 0);
        h.advance(13000);
        assert.equal(h.current.player.video.muted, false);
    });

    test('synthetic resilience: ' + file + ' only rolls back mute changes owned by the cancelled recovery', async () => {
        for (const reason of ['pause', 'pip', 'mute', 'replacement', 'navigation', 'already-muted']) {
            const h = recoveryHarness(file);
            const original = h.current.player.video;
            original.muted = reason === 'already-muted';
            const pending = h.context.doTwitchPlayerTask(false, true, 'early');
            if (reason === 'pause') h.context.playerBufferState.userPauseIntent = true;
            if (reason === 'pip') h.context.document.pictureInPictureElement = {};
            if (reason === 'mute') h.storage.set('video-muted', '{"default":true}');
            if (reason === 'replacement') h.current.player = h.makePlayer();
            if (reason === 'navigation') h.window.location.href = 'https://www.twitch.tv/other';
            h.context.doTwitchPlayerTask.recovery.cancel();
            assert.equal(await pending, false);
            assert.equal(original.muted, !['pause', 'pip'].includes(reason), reason);
            h.advance(13000);
            assert.equal(original.muted, !['pause', 'pip'].includes(reason), reason + ' delayed callbacks');
            if (reason === 'replacement') assert.equal(h.current.player.video.muted, true);
        }
    });

    test('synthetic resilience: ' + file + ' waits through temporary player removal during replacement', async () => {
        const h = recoveryHarness(file);
        const pending = h.context.doTwitchPlayerTask(false, true, 'early');
        h.context.getPlayerAndState = () => null;
        h.advance(450);
        assert.equal(h.context.doTwitchPlayerTask.recovery.promise, pending);
        h.current.player = h.makePlayer();
        h.context.getPlayerAndState = () => h.current;
        h.advance(150);
        assert.equal(h.current.player.plays, 1);
        h.current.player.video.currentTime++;
        h.advance(150);
        assert.equal(await pending, true);
        assert.equal(h.reloads.length, 1);
    });

    test('synthetic resilience: ' + file + ' forwards ordinary worker Request inputs without losing options', async () => {
        const calls = [];
        const { context } = harness(file, { fetch: async (...args) => { calls.push(args); return new Response('{}'); } });
        context.hookWorkerFetch();
        const request = new Request('https://fixture.invalid/passthrough', { method: 'POST', headers: { 'X-Fixture': 'kept' }, body: '{}' });
        await context.fetch(request);
        assert.equal(calls[0][0], request);
        assert.equal(calls[0][0].headers.get('X-Fixture'), 'kept');
        assert.equal(request.bodyUsed, false);
    });

    test('synthetic resilience: ' + file + ' ignores a master response superseded by another channel', async () => {
        const pending = new Map();
        const { context } = harness(file, { fetch: input => new Promise(resolve => pending.set(String(input), resolve)) });
        context.hookWorkerFetch();
        const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720,CODECS="avc1.4d4028"\nhttps://fixture.invalid/variant\n';
        const firstUrl = 'https://usher.ttvnw.net/api/channel/hls/first.m3u8?token=fixture';
        const secondUrl = 'https://usher.ttvnw.net/api/channel/hls/second.m3u8?token=fixture';
        const first = context.fetch(firstUrl), second = context.fetch(secondUrl);
        pending.get(secondUrl)(new Response(master));
        await second;
        pending.get(firstUrl)(new Response(master));
        await first;
        assert.equal(context.ActiveStreamInfo.ChannelName, 'second');
        assert.equal(context.StreamInfos.first, undefined);
        assert.equal(context.StreamInfosByUrl['https://fixture.invalid/variant'].ChannelName, 'second');
    });

    test('synthetic resilience: ' + file + ' expires a token relay when the main thread never responds', async () => {
        const timers = new Map();
        let id = 0;
        const { context, messages } = harness(file, {
            setTimeout(callback, delay) { timers.set(++id, { callback, delay }); return id; },
            clearTimeout(timer) { timers.delete(timer); }, pendingFetchRequests: new Map()
        });
        const pending = context.getAccessToken('fixture', 'popout', 1750);
        assert.equal(messages[0].value.timeout, 1750);
        const timer = [...timers.values()][0];
        assert.equal(timer.delay, 1750);
        timer.callback();
        await assert.rejects(pending, /timed out/);
        assert.equal(context.pendingFetchRequests.size, 0);
    });

    test('synthetic resilience: ' + file + ' recovers playback when localStorage is unavailable', async () => {
        const h = recoveryHarness(file);
        h.context.localStorage.getItem = () => { throw new Error('storage blocked'); };
        const pending = h.context.doTwitchPlayerTask(false, true, 'early');
        h.advance(150);
        h.current.player.video.currentTime++;
        h.advance(150);
        assert.equal(await pending, true);
        h.advance(5500);
        assert.equal(h.reloads.length, 1);
    });

    test('synthetic resilience: ' + file + ' coalesces reloads and resumes the replacement player', async () => {
        const { context, current, makePlayer, advance, reloads } = recoveryHarness(file);
        const oldPlayer = current.player;
        const result = context.doTwitchPlayerTask(false, true, 'early');
        assert.equal(context.doTwitchPlayerTask(false, true, 'early'), result);
        const replacement = makePlayer();
        replacement.video.paused = true;
        current.player = replacement;
        advance(150);
        assert.equal(oldPlayer.plays, 0);
        assert.equal(replacement.plays, 1);
        replacement.video.currentTime += 1;
        advance(150);
        assert.equal(await result, true);
        assert.equal(reloads.length, 1);
        assert.equal(context.doTwitchPlayerTask.recovery, null);
    });

    test('synthetic resilience: ' + file + ' bounds player recovery and stops for navigation, pause and PiP', async () => {
        const stalled = recoveryHarness(file);
        const result = stalled.context.doTwitchPlayerTask(false, true, 'early');
        stalled.advance(13000);
        assert.equal(await result, false);
        assert.equal(stalled.reloads.length, 2);
        for (const reason of ['channel', 'vod', 'pause', 'pip']) {
            const h = recoveryHarness(file);
            const pending = h.context.doTwitchPlayerTask(false, true, 'early');
            if (reason === 'channel') h.window.location.href = 'https://www.twitch.tv/another';
            if (reason === 'vod') h.current.state.props.content.type = 'video';
            if (reason === 'pause') h.context.playerBufferState.userPauseIntent = true;
            if (reason === 'pip') h.context.document.pictureInPictureElement = {};
            h.advance(13000);
            assert.equal(await pending, false);
            assert.equal(h.reloads.length, 1);
            assert.equal(h.current.player.plays, 0);
        }
        const ios = recoveryHarness(file);
        ios.context.iosSoftReload = true;
        ios.context.doTwitchPlayerTask(false, true, 'early');
        assert.equal(ios.reloads[0].isNewMediaPlayerInstance, false);
        assert.equal(ios.reloads[0].refreshAccessToken, true);
        ios.context.doTwitchPlayerTask.recovery.cancel();
    });

    test('synthetic resilience: ' + file + ' completes recovery across Drops mini-player navigation', async () => {
        for (const startOnDrops of [false, true]) {
            const h = recoveryHarness(file);
            h.current.player.core.state = { path: 'https://usher.ttvnw.net/api/v2/channel/hls/fixture.m3u8?token=fixture' };
            const drops = 'https://www.twitch.tv/drops/inventory';
            if (startOnDrops) h.window.location.href = drops;
            const pending = h.context.doTwitchPlayerTask(false, true, 'early');
            h.window.location.href = startOnDrops ? 'https://www.twitch.tv/fixture' : drops;
            h.advance(150);
            h.current.player.video.currentTime++;
            h.advance(150);
            assert.equal(await pending, true);
            assert.equal(h.current.player.plays, 1);
            assert.equal(h.reloads.length, 1);
            h.advance(3000);
            assert.equal(h.current.player.video.muted, false);
        }
    });

    test('synthetic resilience: ' + file + ' cancels recovery when the Drops mini-player changes channel', async () => {
        const h = recoveryHarness(file);
        h.window.location.href = 'https://www.twitch.tv/drops/inventory';
        h.current.player.core.state = { path: 'https://usher.ttvnw.net/api/channel/hls/fixture.m3u8?token=fixture' };
        const pending = h.context.doTwitchPlayerTask(false, true, 'early');
        h.current.player.core.state.path = 'https://usher.ttvnw.net/api/channel/hls/other.m3u8?token=fixture';
        h.advance(13000);
        assert.equal(await pending, false);
        assert.equal(h.current.player.plays, 0);
        assert.equal(h.reloads.length, 1);
    });

    test('synthetic resilience: ' + file + ' preserves mute and settings changes made during recovery', async () => {
        const h = recoveryHarness(file);
        h.current.player.video.muted = false;
        h.storage.set('volume', '0.8');
        h.storage.set('video-muted', '{"default":false}');
        h.context.doTwitchPlayerTask(false, true, 'early');
        const replacement = h.makePlayer();
        h.current.player = replacement;
        h.storage.set('volume', '0.2');
        h.storage.set('video-muted', '{"default":true}');
        h.advance(5500);
        assert.equal(h.storage.get('volume'), '0.2');
        assert.equal(h.storage.get('video-muted'), '{"default":true}');
        assert.equal(replacement.video.muted, true);
        h.context.doTwitchPlayerTask.recovery.cancel();
    });

    test('synthetic resilience: ' + file + ' ranks backup codec compatibility ahead of resolution', () => {
        const { context } = harness(file);
        const variant = (codec, resolution, name) => '#EXT-X-STREAM-INF:' + (codec ? 'CODECS="' + codec + '",' : '') + 'RESOLUTION=' + resolution + ',FRAME-RATE=60,BANDWIDTH=3000000\nhttps://fixture.invalid/' + name + '\n';
        const hevc = variant('hvc1.1.6.L120', '1920x1080', 'hevc');
        const avc = variant('mp4a.40.2,avc1.4d4028', '1280x720', 'avc');
        const av1 = variant('av01.0.08M.08', '1920x1080', 'av1');
        const unknown = variant(null, '1920x1080', 'unknown');
        const resolution = { Resolution: '1920x1080', FrameRate: 60, Codecs: 'avc1.4d4028' };
        assert.equal(context.getStreamUrlForResolution('#EXTM3U\n' + hevc + unknown + av1 + avc, resolution), 'https://fixture.invalid/avc');
        assert.equal(context.getStreamUrlForResolution('#EXTM3U\n' + hevc + unknown + av1, resolution), 'https://fixture.invalid/unknown');
        assert.equal(context.getStreamUrlForResolution('#EXTM3U\n' + avc + hevc, { ...resolution, Codecs: 'hvc1.1' }), 'https://fixture.invalid/hevc');
        assert.equal(context.getStreamUrlForResolution('#EXTM3U\n' + avc + av1, { ...resolution, Codecs: 'av01.0' }), 'https://fixture.invalid/av1');
        assert.equal(context.getStreamUrlForResolution('#EXTM3U\n' + hevc, resolution), 'https://fixture.invalid/hevc');
    });

    test('synthetic resilience: ' + file + ' uses the pre-reset freeze count for post-ad recovery', async () => {
        for (const polls of [1, 2, 9]) {
            const { context, messages } = harness(file);
            const { url, stream } = registerStream(context, {
                IsShowingAd: true, HasConfirmedAdAttrs: true, CleanPlaylistCount: 2,
                NumStrippedAdSegments: 4, TotalAllStrippedPolls: polls,
                CycleRescuedThisBreak: true, EarlyReloadCount: 0
            });
            await context.processM3U8(url, clean, null);
            assert.equal(stream.IsShowingAd, false);
            assert.equal(stream.TotalAllStrippedPolls, 0);
            assert.equal(messages.filter(message => message.key === 'ReloadPlayer').length, polls > 2 ? 1 : 0);
        }
    });

    test('synthetic resilience: ' + file + ' confirms advancing clean playlists and bounds marker bouncing', async () => {
        let now = 100000;
        const make = () => {
            const { context } = harness(file, { Date: class extends Date { static now() { return now; } } });
            context.BackupSwapFirst = false;
            return { context, ...registerStream(context, { IsShowingAd: true, HasConfirmedAdAttrs: true }) };
        };
        const repeated = make();
        for (let poll = 0; poll < 8; poll++) {
            now += 2500;
            await repeated.context.processM3U8(repeated.url, clean, null);
        }
        assert.equal(repeated.stream.IsShowingAd, true);
        assert.equal(repeated.stream.CleanPlaylistCount, 1);
        for (const sequence of [101, 102]) {
            await repeated.context.processM3U8(repeated.url, clean.replace('SEQUENCE:100', 'SEQUENCE:' + sequence), null);
        }
        assert.equal(repeated.stream.IsShowingAd, false);
        const bounced = make();
        const start = now;
        for (let poll = 0; poll <= 6; poll++) {
            now = start + poll * 2500;
            let text = clean.replace('SEQUENCE:100', 'SEQUENCE:' + (100 + poll));
            if (poll % 2) text = text.replace('#EXT-X-TARGETDURATION', '#EXT-X-DATERANGE:CLASS="twitch-stitched-ad"\n#EXT-X-TARGETDURATION');
            await bounced.context.processM3U8(bounced.url, text, null);
        }
        assert.equal(bounced.stream.IsShowingAd, false);
        const sustained = make();
        await sustained.context.processM3U8(sustained.url, clean, null);
        now += 13000;
        await sustained.context.processM3U8(sustained.url, clean.replace('#EXT-X-TARGETDURATION', '#EXT-X-DATERANGE:CLASS="twitch-stitched-ad"\n#EXT-X-TARGETDURATION'), null);
        assert.equal(sustained.stream.PendingAdEndAt, 0);
        assert.equal(sustained.stream.IsShowingAd, true);
    });

    test('synthetic resilience: ' + file + ' orders playlist state updates and discards obsolete responses', async () => {
        const { context } = harness(file);
        const { url, stream } = registerStream(context);
        const seen = [];
        let release;
        context.processStreamPlaylist = async (url, text) => {
            seen.push(text);
            if (text === 'first') await new Promise(resolve => { release = resolve; });
            if (text === 'error') throw new Error('fixture error');
            return 'processed ' + text;
        };
        const first = context.processM3U8(url, 'first', null, 1, stream);
        await new Promise(setImmediate);
        const second = context.processM3U8(url, 'second', null, 2, stream);
        assert.deepEqual(seen, ['first']);
        release();
        assert.deepEqual(await Promise.all([first, second]), ['processed first', 'processed second']);
        assert.equal(await context.processM3U8(url, 'late first', null, 1, stream), 'processed second');
        await assert.rejects(context.processM3U8(url, 'error', null, 3, stream), /fixture error/);
        assert.equal(await context.processM3U8(url, 'after error', null, 4, stream), 'processed after error');
        registerStream(context);
        const obsolete = await context.processM3U8(url, clean, null, 5, stream);
        assert.match(obsolete, /#EXTM3U/);
        assert.ok(!seen.includes(clean));
    });

    test('synthetic resilience: ' + file + ' rejects replaced-worker and wrong-channel messages and accepts embeds', () => {
        const worker = {}, replaced = {};
        const window = { location: { href: 'https://www.twitch.tv/fixture' } };
        const { context, messages } = harness(file, { window, twitchWorkers: [worker] });
        const { stream } = registerStream(context);
        assert.equal(context.isCurrentStreamMessage(worker, { channelName: 'fixture' }), true);
        assert.equal(context.isCurrentStreamMessage(replaced, { channelName: 'fixture' }), false);
        assert.equal(context.isCurrentStreamMessage(worker, { channelName: 'old' }), false);
        window.location.href = 'https://player.twitch.tv/?channel=fixture&parent=fixture.invalid';
        assert.equal(context.isCurrentStreamMessage(worker, { channelName: 'fixture' }), true);
        context.postStreamMessage(stream, { key: 'ReloadPlayer' });
        assert.equal(messages.length, 1);
        registerStream(context);
        context.postStreamMessage(stream, { key: 'ReloadPlayer' });
        assert.equal(messages.length, 1);
    });

    test('synthetic resilience: ' + file + ' matches Drops messages to the live mini-player source', () => {
        const h = recoveryHarness(file), worker = {}, replaced = {};
        h.context.twitchWorkers = [worker];
        h.window.location.href = 'https://www.twitch.tv/drops/inventory';
        for (const version of ['', 'v2/']) {
            h.current.player.core.state = { path: 'https://usher.ttvnw.net/api/' + version + 'channel/hls/FiXtUrE.m3u8?token=fixture' };
            assert.equal(h.context.isCurrentStreamMessage(worker, { channelName: 'fixture' }), true);
            assert.equal(h.context.isCurrentStreamMessage(worker, { channelName: 'other' }), false);
            assert.equal(h.context.isCurrentStreamMessage(worker, { channelName: 'drops' }), false);
            assert.equal(h.context.isCurrentStreamMessage(replaced, { channelName: 'fixture' }), false);
        }
        for (const path of [undefined, 'https://video-edge.example.net/chunked.m3u8', 'https://usher.ttvnw.net/vod/fixture.m3u8']) {
            h.current.player.core.state.path = path;
            assert.equal(h.context.isCurrentStreamMessage(worker, { channelName: 'fixture' }), false);
        }
        h.current.player.core.state.path = 'https://usher.ttvnw.net/api/channel/hls/fixture.m3u8';
        h.current.state.props.content.type = 'video';
        assert.equal(h.context.isCurrentStreamMessage(worker, { channelName: 'fixture' }), false);
    });

    test('synthetic resilience: ' + file + ' times out backup headers and bodies and rejects invalid playlists', async () => {
        const timers = new Map();
        let id = 0;
        const { context } = harness(file, {
            setTimeout(callback, delay) { timers.set(++id, { callback, delay }); return id; },
            clearTimeout(timer) { timers.delete(timer); }
        });
        for (const body of [false, true]) {
            const pending = context.fetchPlaylist('https://fixture.invalid/backup', async (url, { signal }) => {
                const hang = () => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
                return body ? { status: 200, text: hang } : hang();
            });
            await new Promise(setImmediate);
            assert.equal(timers.size, 1);
            const timer = [...timers.values()][0];
            assert.equal(timer.delay, 4000);
            timer.callback();
            assert.equal(await pending, null);
            assert.equal(timers.size, 0);
        }
        for (const text of ['<html>error</html>', '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=123\nhttps://fixture.invalid/variant']) {
            assert.equal(await context.fetchPlaylist('https://fixture.invalid/backup', async () => new Response(text), 4000, true), null);
        }
        assert.match(await context.fetchPlaylist('https://fixture.invalid/backup', async () => new Response(clean), 4000, true), /#EXTINF:/);
        assert.equal(timers.size, 0);
    });

    test('synthetic resilience: ' + file + ' bounds a backup search and backs off failed searches', async () => {
        let now = 100000, tokens = 0;
        const { context } = harness(file, { Date: class extends Date { static now() { return now; } } });
        const { url, stream } = registerStream(context, { IsShowingAd: true, HasConfirmedAdAttrs: true });
        context.getAccessToken = async (channel, type, timeout) => {
            tokens++;
            assert.ok(timeout > 0 && timeout <= 4000);
            now += timeout;
            throw new Error('fixture timeout');
        };
        const marked = clean.replace('#EXT-X-TARGETDURATION', '#EXT-X-DATERANGE:CLASS="twitch-stitched-ad"\n#EXT-X-TARGETDURATION');
        await context.processM3U8(url, marked, async () => { throw new Error('unexpected fetch'); });
        assert.equal(now, 108000);
        assert.equal(tokens, 2);
        assert.equal(stream.BackupRetryAt, 111000);
        await context.processM3U8(url, marked, async () => { throw new Error('unexpected fetch'); });
        assert.equal(tokens, 2);
        now = 111001;
        await context.processM3U8(url, marked, async () => { throw new Error('unexpected fetch'); });
        assert.ok(tokens > 2);
    });

    test('synthetic resilience: ' + file + ' processes query, v2 and relative media URLs from master playlists', async () => {
        for (const uri of ['https://fixture.invalid/index.m3u8?token=fixture', 'https://fixture.invalid/v1/chunked/stream', '../fixture/chunked?token=fixture']) {
            const masterUrl = 'https://usher.ttvnw.net/api/v2/channel/hls/fixture.m3u8?token=fixture';
            const mediaUrl = new URL(uri, masterUrl).href;
            const master = '#EXTM3U\r\n#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,FRAME-RATE=60,CODECS="avc1.4d4028"\r\n' + uri + '\r\n';
            const calls = [], processed = [];
            const { context } = harness(file, { fetch: async (input, options) => {
                const url = input instanceof Request ? input.url : String(input);
                calls.push({ input, options });
                return new Response(url === masterUrl ? master : clean);
            } });
            context.processM3U8 = async (url, text) => { processed.push(url); return text + '#fixture-processed\n'; };
            context.hookWorkerFetch();
            await context.fetch(masterUrl);
            assert.equal(context.StreamInfos.fixture.ResolutionList.length, 1);
            assert.equal(context.StreamInfos.fixture.ResolutionList[0].Url, mediaUrl);
            const controller = new AbortController();
            const request = new Request(mediaUrl, { headers: { 'X-Fixture': 'preserved' }, signal: controller.signal });
            assert.match(await (await context.fetch(request)).text(), /#fixture-processed/);
            assert.equal(calls.at(-1).input.headers.get('X-Fixture'), 'preserved');
            controller.abort();
            assert.equal(calls.at(-1).input.signal.aborted, true);
            await context.fetch(new URL(mediaUrl));
            await context.fetch(masterUrl);
            assert.equal(context.StreamInfos.fixture.ResolutionList.length, 1);
            assert.deepEqual(processed, [mediaUrl, mediaUrl]);
            assert.ok(calls.every(call => call.input !== undefined));
        }
    });

    test('synthetic resilience: ' + file + ' preserves enhanced variants without resolution during AVC rewriting', async () => {
        for (const codec of ['hvc1.1.6.L120', 'av01.0.08M.08']) {
            const avcUrl = 'https://fixture.invalid/avc.m3u8';
            const enhancedUrl = 'https://fixture.invalid/enhanced.m3u8';
            const unknownUrl = 'https://fixture.invalid/no-resolution.m3u8';
            const enhancedLine = '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,CODECS="' + codec + '"';
            const unknownLine = '#EXT-X-STREAM-INF:BANDWIDTH=6000000,CODECS="' + codec + '"';
            const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720,CODECS="avc1.4d4028"\n'
                + avcUrl + '\n' + enhancedLine + '\n' + enhancedUrl + '\n' + unknownLine + '\n' + unknownUrl + '\n';
            const { context } = harness(file, { fetch: async () => new Response(master) });
            context.hookWorkerFetch();
            const response = await context.fetch('https://usher.ttvnw.net/api/channel/hls/fixture.m3u8');
            assert.equal(await response.text(), master);
            const rewritten = context.StreamInfos.fixture.ModifiedM3U8;
            assert.ok(rewritten.includes(enhancedLine.replace(codec, 'avc1.4d4028') + '\n' + avcUrl));
            assert.ok(!rewritten.includes(enhancedUrl));
            assert.ok(rewritten.includes(unknownLine + '\n' + unknownUrl + '\n'));
        }
    });

    test('synthetic resilience: ' + file + ' serves untouched media and master playlists when processing fails', async () => {
        for (const url of ['https://fixture.invalid/live.m3u8', 'https://usher.ttvnw.net/api/channel/hls/fixture.m3u8?token=fixture']) {
            const bodyError = new Error('fixture body failed');
            const untouched = { status: 200, text: async () => { throw bodyError; } };
            const { context } = harness(file, { fetch: async () => untouched });
            context.hookWorkerFetch();
            assert.equal(await context.fetch(url), untouched);
        }
        const untouched = new Response(clean);
        const { context } = harness(file, { fetch: async () => untouched });
        context.processM3U8 = async () => { throw new Error('fixture parser failed'); };
        context.hookWorkerFetch();
        assert.equal(await context.fetch('https://fixture.invalid/live.m3u8'), untouched);
        const response = new Response('unavailable', { status: 503 });
        const failed = harness(file, { fetch: async () => response }).context;
        failed.hookWorkerFetch();
        assert.equal((await failed.fetch('https://fixture.invalid/live.m3u8')).status, response.status);
    });

    test('synthetic resilience: ' + file + ' forwards GQL fetch inputs and captures every supported header format', async () => {
        const calls = [], updates = [];
        const window = { fetch: async (...args) => { calls.push(args); return new Response('{}'); } };
        const { context } = harness(file, { window });
        context.postTwitchWorkerMessage = (...args) => updates.push(args);
        context.hookFetch();
        await window.fetch('https://gql.twitch.tv/gql');
        await window.fetch('https://gql.twitch.tv/gql', { method: 'POST', body: '{}' });
        for (const headers of [
            { 'x-device-id': 'fixture', authorization: 'OAuth fixture' },
            new Headers({ 'X-Device-Id': 'fixture', Authorization: 'OAuth fixture' }),
            [['X-Device-Id', 'fixture'], ['Authorization', 'OAuth fixture']]
        ]) {
            context.GQLDeviceID = null;
            await window.fetch(new URL('https://gql.twitch.tv/gql'), { headers });
            assert.equal(context.GQLDeviceID, 'fixture');
        }
        const request = new Request('https://gql.twitch.tv/gql', {
            method: 'POST', headers: { 'Client-Session-Id': 'session' }, body: '{}'
        });
        await window.fetch(request);
        assert.equal(context.ClientSession, 'session');
        assert.equal(calls.length, 6);
        assert.equal(calls.at(-1)[0], request);
        assert.equal(request.bodyUsed, false);
        assert.ok(updates.some(([key]) => key === 'UpdateAuthorizationHeader'));
        const body = JSON.stringify({ operationName: 'PlaybackAccessToken', variables: { playerType: 'site' } });
        await window.fetch('https://gql.twitch.tv/gql', { method: 'POST', body });
        assert.equal(JSON.parse(calls.at(-1)[1].body).variables.playerType, context.ForceAccessTokenPlayerType);
    });
}

for (const file of files) {
    test('synthetic resilience: pruneStreamInfos keeps a paused player\'s stream registered (' + file + ')', () => {
        let now = 1e9;
        const { context } = harness(file, { Date: class extends Date { static now() { return now; } } });
        const age = context.StreamInfoMaxAgeMs;
        const add = (name, url, seenAgo) => {
            const stream = context.createStreamInfo(name, '', '');
            stream.LastSeenAt = now - seenAgo;
            stream.Urls[url] = {};
            context.StreamInfos[name] = stream;
            context.StreamInfosByUrl[url] = stream;
        };
        // Only stream, paused for longer than the max age: nothing else is polled, so it stays registered
        add('paused', 'https://fixture.invalid/paused.m3u8', age + 60000);
        context.pruneStreamInfos();
        assert.ok(context.StreamInfos.paused);
        assert.ok(context.StreamInfosByUrl['https://fixture.invalid/paused.m3u8']);
        // The user moved on to another channel: the stale stream is pruned, the active one stays
        add('active', 'https://fixture.invalid/active.m3u8', 1000);
        context.pruneStreamInfos();
        assert.equal(context.StreamInfos.paused, undefined);
        assert.equal(context.StreamInfosByUrl['https://fixture.invalid/paused.m3u8'], undefined);
        assert.ok(context.StreamInfos.active);
        // Malformed entries are always dropped
        context.StreamInfos.broken = { LastSeenAt: 0, Urls: {} };
        context.pruneStreamInfos();
        assert.equal(context.StreamInfos.broken, undefined);
    });

    test('synthetic resilience: a mute the user sets is tracked, Twitch\'s and vaft\'s own are not (' + file + ')', () => {
        let now = 1e9;
        const listeners = {};
        class FakeVideo { constructor() { this.muted = false; } }
        const video = new FakeVideo();
        const state = { userMuteIntent: false, lastUserInputAt: 0, lastOwnMuteAt: 0 };
        const { context } = harness(file, {
            Date: class extends Date { static now() { return now; } },
            HTMLVideoElement: FakeVideo, playerBufferState: state,
            document: { addEventListener(name, fn) { (listeners[name] ||= []).push(fn); } }
        });
        context.getPlayerVideoElement = () => video;
        context.trackUserMuteIntent();
        const fire = (name, event) => listeners[name].forEach(fn => fn(event));
        const volumeChange = muted => { video.muted = muted; fire('volumechange', { target: video }); };
        // Mute without any user input: Twitch's own, not recorded
        volumeChange(true);
        assert.equal(state.userMuteIntent, false);
        // Typing in chat does not count as input
        fire('keydown', { target: { tagName: 'TEXTAREA' } });
        volumeChange(false); volumeChange(true);
        assert.equal(state.userMuteIntent, false);
        // The "m" key outside a text field, then a mute: the user's choice
        fire('keydown', { target: { tagName: 'BODY' } });
        volumeChange(false); volumeChange(true);
        assert.equal(state.userMuteIntent, true);
        // vaft's own unmute right after a reload is not taken for the user's
        now += 5000;
        fire('keydown', { target: { tagName: 'BODY' } });
        state.lastOwnMuteAt = now;
        volumeChange(false);
        assert.equal(state.userMuteIntent, true);
        // A real unmute by the user clears the intent
        now += 2000;
        fire('keydown', { target: { tagName: 'BODY' } });
        volumeChange(true); volumeChange(false);
        assert.equal(state.userMuteIntent, false);
        // Input more than 1.5s before the change does not count
        now += 5000;
        volumeChange(true);
        assert.equal(state.userMuteIntent, false);
    });
}

for (const file of files) {
    test('synthetic resilience: planPlayerErrorRecovery limits error recovery reloads (' + file + ')', () => {
        const playerErrorState = { enabled: true, firstSeenAt: 0, logged: false, recoveries: [], gaveUpAt: 0 };
        const { context } = harness(file, { playerErrorState });
        const plan = (...args) => context.planPlayerErrorRecovery(...args);
        const t0 = 1e9;
        assert.equal(plan(null, t0, 5000, 1000, true), null, 'no error code, nothing to do');
        assert.equal(plan('4000', t0, 5000, 120000, false), null, 'error unrelated to vaft is left alone');
        assert.equal(plan('4000', t0, 1000, 1000, false), null, 'error must be visible for 2s first');
        assert.equal(plan('4000', t0, 5000, 1000, false).reload, true, 'recent vaft reload');
        assert.equal(plan('4000', t0 + 5000, 8000, 1000, false), null, '15s between attempts');
        assert.equal(plan('4000', t0 + 20000, 8000, 120000, true).reload, true, 'ad break counts without a recent reload');
        const gaveUp = plan('4000', t0 + 40000, 8000, 1000, false);
        assert.equal(gaveUp.reload, false, 'third attempt in 10 minutes gives up');
        assert.match(gaveUp.log, /giving up/);
        assert.equal(plan('4000', t0 + 60000, 8000, 1000, false), null, 'one giving up line per 10 minutes');
        assert.equal(plan('4000', t0 + 700000, 8000, 1000, false).reload, true, 'window expired');
        playerErrorState.enabled = false;
        assert.equal(plan('4000', t0 + 2e6, 8000, 1000, false), null, 'opt-out');
    });

    test('synthetic resilience: ' + file + ' replaces a player stopped by Twitch\'s error screen after a vaft reload', () => {
        const h = monitorHarness(file);
        const { context, current } = h;
        let overlay = null;
        context.PlayerErrorPattern = /(?:Error|Fehler)\s*#([1-4]000)\b/;
        context.playerErrorState = { enabled: true, firstSeenAt: 0, logged: false, recoveries: [], gaveUpAt: 0 };
        context.document.querySelector = () => overlay;
        // Twitch's error screen: the player counts as paused and nothing acts on it
        current.player.isPaused = () => true;
        current.player.core.paused = true;
        current.player.video.paused = true;
        context.playerBufferState.lastReloadAt = context.Date.now();
        assert.equal(context.findPlayerErrorCode(), null);
        overlay = { textContent: 'This video is either unavailable or not supported in this browser. (Error #4000)' };
        assert.equal(context.findPlayerErrorCode(), '4000');
        h.advance(300);
        const before = h.reloads.length;
        context.doTwitchPlayerTask(false, true, 'early');
        assert.equal(h.reloads.length, before, 'a paused player ignores an ordinary early reset');
        h.advance(4000);
        assert.equal(h.reloads.length, before + 1, 'the monitor tick replaced the dead player');
        assert.equal(h.reloads.at(-1).isNewMediaPlayerInstance, true);
        assert.equal(h.reloads.at(-1).refreshAccessToken, true);
        assert.match(context.playerBufferState.lastReloadDesc, /hard, error-recovery/);
        context.doTwitchPlayerTask.recovery?.cancel();
    });

    test('synthetic resilience: ' + file + ' leaves a Twitch error alone when vaft did not cause it', () => {
        const h = monitorHarness(file);
        const { context, current } = h;
        context.PlayerErrorPattern = /(?:Error|Fehler)\s*#([1-4]000)\b/;
        context.playerErrorState = { enabled: true, firstSeenAt: 0, logged: false, recoveries: [], gaveUpAt: 0 };
        context.document.querySelector = () => ({ textContent: 'Error #2000' });
        current.player.isPaused = () => true;
        current.player.core.paused = true;
        current.player.video.paused = true;
        context.playerBufferState.lastReloadAt = 0;
        context.playerBufferState.inAdBreak = false;
        const before = h.reloads.length;
        h.advance(5000);
        assert.equal(h.reloads.length, before);
    });
    test('synthetic resilience: ' + file + ' applies the reload cooldown to end-of-break reloads', async () => {
        const now = 1000000;
        const FixedDate = class extends Date { static now() { return now; } };
        const escalated = [now - 200000, now - 150000, now - 100000];
        for (const [label, values, cooldown, expected] of [
            ['stripped break, reload 10s ago', { NumStrippedAdSegments: 4, LastPlayerReload: now - 10000 }, 30, 'PauseResumePlayer'],
            ['backup break, reload 10s ago', { LastCommittedBackupPlayerType: 'popout', LastPlayerReload: now - 10000 }, 30, 'PauseResumePlayer'],
            ['cooldown elapsed', { NumStrippedAdSegments: 4, LastPlayerReload: now - 31000 }, 30, 'ReloadPlayer'],
            ['cooldown disabled', { NumStrippedAdSegments: 4, LastPlayerReload: now - 10000 }, 0, 'ReloadPlayer'],
            ['no earlier reload', { LastCommittedBackupPlayerType: 'autoplay' }, 30, 'ReloadPlayer'],
            ['leaving a modified master without stripping or a backup', { LastPlayerReload: now - 10000, IsUsingModifiedM3U8: true }, 30, 'ReloadPlayer'],
            ['autoplay backup during cooldown', { LastPlayerReload: now - 10000, LastCommittedBackupPlayerType: 'autoplay' }, 30, 'ReloadPlayer'],
            ['autoplay backup during cooldown after stripping', { NumStrippedAdSegments: 4, LastPlayerReload: now - 10000, LastCommittedBackupPlayerType: 'autoplay' }, 30, 'ReloadPlayer'],
            ['leaving a modified master', { NumStrippedAdSegments: 4, LastPlayerReload: now - 10000, IsUsingModifiedM3U8: true }, 30, 'ReloadPlayer'],
            ['escalated to 90s, reload 60s ago', { NumStrippedAdSegments: 4, LastPlayerReload: now - 60000, ReloadTimestamps: escalated.slice() }, 30, 'PauseResumePlayer'],
            ['escalated to 90s, reload 91s ago', { NumStrippedAdSegments: 4, LastPlayerReload: now - 91000, ReloadTimestamps: escalated.slice() }, 30, 'ReloadPlayer']
        ]) {
            const { context, messages } = harness(file, { Date: FixedDate });
            context.ReloadCooldownSeconds = cooldown;
            const { url, stream } = registerStream(context, {
                IsShowingAd: true, HasConfirmedAdAttrs: true, CleanPlaylistCount: 2, ...values
            });
            await context.processM3U8(url, clean, null);
            const actions = messages.filter(message => ['ReloadPlayer', 'PauseResumePlayer'].includes(message.key));
            assert.deepEqual(actions.map(message => message.key), [expected], 'reload cooldown not applied: ' + label);
            assert.equal(stream.IsShowingAd, false);
            assert.equal(stream.IsUsingModifiedM3U8, false);
        }
    });

    test('synthetic resilience: ' + file + ' escapes captured values written into the worker source', () => {
        const source = readScript(file), nodes = scriptNodes(source);
        const template = nodes.find(node => node.type === 'VariableDeclarator' && node.id.name === 'newBlobStr').init;
        const context = createScriptContext(source, { console, URL, twitchBlobUrl: 'blob:https://www.twitch.tv/fixture' }, nodes);
        const values = {
            ForceAccessTokenPlayerType: 'pop\'out\\"\n', GQLDeviceID: 'device\'id', AuthorizationHeader: 'OAuth a\'b\\',
            ClientIntegrityHeader: 'v4.public.\'x\'', ClientVersion: '1\n2', ClientSession: 'se\\ssion'
        };
        Object.assign(context, values);
        const worker = vm.runInContext(source.slice(template.start, template.end), context);
        try {
            acorn.parse(worker, { ecmaVersion: 2022 });
        } catch (error) {
            assert.fail('worker source broken by an injected value: ' + error.message);
        }
        const injected = worker.slice(worker.indexOf('declareOptions(self);'));
        for (const [name, value] of Object.entries(values)) {
            const assigned = new RegExp('^\\s*' + name + ' = (.*);$', 'm').exec(injected);
            assert.equal(vm.runInNewContext(assigned[1]), value, name);
        }
    });

    test('synthetic resilience: ' + file + ' bounds reloads after repeated worker crashes', () => {
        const { context } = harness(file);
        assert.equal(typeof context.allowWorkerCrashReload, 'function', 'worker crash reloads are unbounded');
        assert.equal(context.allowWorkerCrashReload(1000), true);
        assert.equal(context.allowWorkerCrashReload(2000), true);
        assert.equal(context.allowWorkerCrashReload(3000), false);
        assert.equal(context.allowWorkerCrashReload(300999), false);
        assert.equal(context.allowWorkerCrashReload(301001), true);
        assert.equal(context.allowWorkerCrashReload(301002), false);
    });

    const marked = clean.replace('#EXT-X-TARGETDURATION', '#EXT-X-DATERANGE:CLASS="twitch-stitched-ad"\n#EXT-X-TARGETDURATION');
    function backupHarness(adLaden, failing = []) {
        const now = 1000000, tokens = [];
        const h = harness(file, { Date: class extends Date { static now() { return now; } } });
        h.context.getAccessToken = async (channel, type) => {
            tokens.push(type);
            if (failing.includes(type)) throw new Error('fixture server error');
            return { status: 200, json: async () => ({ data: { streamPlaybackAccessToken: { signature: 'sig', value: type } } }) };
        };
        const realFetch = async url => {
            const parsed = new URL(url);
            if (parsed.hostname === 'usher.ttvnw.net') {
                return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1920x1080,CODECS="avc1.4d4028",FRAME-RATE=60\nhttps://fixture.invalid/backup-'
                    + parsed.searchParams.get('token') + '.m3u8\n');
            }
            return new Response(adLaden.some(type => url.includes('backup-' + type + '.')) ? marked : clean);
        };
        return { ...h, now, tokens, realFetch };
    }

    test('synthetic resilience: ' + file + ' arms fast autoplay when a Source type only fails its token fetch', async () => {
        for (const [adLaden, failing, expected] of [
            [['site-PS4', 'site', 'popout', 'mobile_web'], ['embed'], true],
            [['site-PS4', 'site', 'popout', 'mobile_web', 'embed'], [], true],
            [[], ['site-PS4', 'site', 'popout', 'mobile_web', 'embed'], false]
        ]) {
            const { context, tokens, realFetch } = backupHarness(adLaden, failing);
            const { url, stream } = registerStream(context);
            await context.processM3U8(url, marked, realFetch);
            assert.deepEqual(tokens, ['site-PS4', 'site', 'popout', 'mobile_web', 'embed', 'autoplay']);
            assert.equal(stream.ActiveBackupPlayerType, 'autoplay');
            assert.equal(stream.LastBreakUsedEscapeHatch, expected, 'fast autoplay arming wrong for failing=' + failing.join('+'));
        }
    });

    test('synthetic resilience: ' + file + ' only pins a clean post-reload backup', async () => {
        for (const hasAds of [true, false]) {
            const { context, now, tokens, realFetch } = backupHarness(hasAds ? ['site'] : []);
            const { url, stream } = registerStream(context, {
                IsShowingAd: true, HasConfirmedAdAttrs: true, LastPlayerReload: now - 100,
                PinnedBackupPlayerType: 'popout', LastCommittedBackupPlayerType: 'site'
            });
            await context.processM3U8(url, marked, realFetch);
            assert.deepEqual(tokens, ['site']);
            assert.equal(stream.ActiveBackupPlayerType, 'site');
            assert.equal(stream.PinnedBackupPlayerType, hasAds ? 'popout' : 'site');
        }
    });

    test('synthetic resilience: ' + file + ' keeps the preferred backup type right after a player reload', async () => {
        for (const [values, expected] of [
            [{ PinnedBackupPlayerType: 'popout' }, 'popout'],
            [{ PinnedBackupPlayerType: 'popout', LastCommittedBackupPlayerType: 'site' }, 'site'],
            [{}, 'site-PS4']
        ]) {
            const { context, now, tokens, realFetch } = backupHarness([]);
            const { url, stream } = registerStream(context, {
                IsShowingAd: true, HasConfirmedAdAttrs: true, LastPlayerReload: now - 100, ...values
            });
            await context.processM3U8(url, marked, realFetch);
            assert.deepEqual(tokens, [expected], 'minimal requests probed the wrong backup type');
            assert.equal(stream.ActiveBackupPlayerType, expected);
        }
    });
}

for (const file of ['vaft/vaft.user.js', 'vaft/vaft-violentmonkey.user.js', 'vaft/vaft-ublock-origin.js']) {
    test('synthetic resilience: ' + file + ' reports break observations independently', async () => {
        for (const seen of [false, true]) for (const backup of [null, 'popout']) {
            const logs = [];
            const { context } = harness(file, { console: { log: (...args) => logs.push(args.join(' ')), error() {} } });
            const { url, stream } = registerStream(context, { IsShowingAd: true, HasConfirmedAdAttrs: true,
                CleanPlaylistCount: 2, AdSegmentsSeenThisBreak: seen, LastCommittedBackupPlayerType: backup });
            await context.processM3U8(url, clean, null);
            const line = logs.find(line => line.includes('Ad break ended with 0 segments stripped'));
            assert.ok(line);
            assert.ok(line.includes(seen ? '; non-live segments observed' : '; no non-live segments observed'));
            assert.ok(line.includes(backup ? '; backup committed: popout' : '; no backup committed'));
            assert.equal(stream.AdSegmentsSeenThisBreak, false);
        }
    });
}

for (const file of ['vaft/vaft.user.js', 'vaft/vaft-violentmonkey.user.js', 'vaft/vaft-ublock-origin.js']) {
    test('synthetic resilience: ' + file + ' tracks segment observations through early returns', async () => {
        const timers = new Set();
        const { context } = harness(file, {
            Date: class extends Date { static now() { return 100000; } },
            setTimeout(callback) { timers.add(callback); return callback; },
            clearTimeout(callback) { timers.delete(callback); }
        });
        context.IsAdStrippingEnabled = false;
        context.BackupSwapFirst = false;
        context.PreferLowQualityBackup = false;
        context.BackupPlayerTypes = ['site'];
        const { url, stream } = registerStream(context);
        const requests = [];
        context.getAccessToken = async (channel, type) => {
            requests.push(type);
            return Response.json({ data: { streamPlaybackAccessToken: { signature: 'fixture', value: type } } });
        };
        const realFetch = async requestUrl => {
            const hostname = new URL(requestUrl).hostname;
            requests.push(hostname);
            return hostname === 'usher.ttvnw.net'
                ? new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1920x1080,CODECS="avc1.4d4028",FRAME-RATE=60\nhttps://fixture.invalid/backup.m3u8\n')
                : new Response(clean);
        };
        const marker = '#EXTM3U\n#EXT-X-DATERANGE:CLASS="twitch-stitched-ad",TYPE="MIDROLL"\n';
        const livePoll = marker + '#EXTINF:2,live\nhttps://fixture.invalid/live.ts\n';
        assert.equal(await context.processM3U8(url, livePoll, realFetch), livePoll);
        assert.equal(stream.CsaiOnlyThisBreak, true);
        assert.equal(stream.AdSegmentsSeenThisBreak, false);
        assert.deepEqual(requests, []);

        assert.equal(await context.processM3U8(url, marker + '#EXTINF:2,ad\nhttps://fixture.invalid/ad.ts\n', realFetch), clean);
        assert.equal(stream.CsaiOnlyThisBreak, false);
        assert.equal(stream.LastCommittedBackupPlayerType, 'site');
        assert.equal(stream.AdSegmentsSeenThisBreak, true);
        assert.deepEqual(requests, ['site', 'usher.ttvnw.net', 'fixture.invalid']);
        await context.processM3U8(url, livePoll, realFetch);
        assert.equal(stream.AdSegmentsSeenThisBreak, true);
        assert.equal(timers.size, 0);
    });
}

for (const file of files) {
    test('synthetic resilience: ' + file + ' restores replacement autoplay on pause or playback', () => {
        for (const originalAutoplay of [false, true]) {
            for (const finish of ['pause', 'playing']) {
                let tick;
                let stopped = false;
                const playerBufferState = { userPauseIntent: false };
                const { context } = harness(file, {
                    playerBufferState,
                    setInterval(callback) { tick = callback; return 1; },
                    clearInterval() { stopped = true; }
                });
                const oldVideo = { _ffz_compressor: true, paused: false };
                const replacement = Object.assign(new EventTarget(), {
                    paused: true, readyState: 1, autoplay: originalAutoplay
                });
                context.getPlayerVideoElement = () => replacement;
                assert.equal(context.armFfzCompressorResume(oldVideo), true);
                tick();
                assert.equal(replacement.autoplay, true);
                if (finish === 'pause') {
                    playerBufferState.userPauseIntent = true;
                    tick();
                    assert.equal(stopped, true);
                } else {
                    replacement.dispatchEvent(new Event('playing'));
                }
                assert.equal(replacement.autoplay, originalAutoplay);
            }
        }
    });

    test('synthetic resilience: ' + file + ' keeps cached player settings current across tabs', () => {
        const values = new Map([['volume', '0.8'], ['video-quality', 'source']]);
        const localStorage = {
            getItem: key => values.get(key) ?? null,
            setItem: (key, value) => values.set(key, value)
        };
        const window = new EventTarget();
        const { context } = harness(file, {
            localStorage, window,
            document: { getElementById: () => null, addEventListener() {} }
        });
        context.initializeTASControls = () => {};
        context.onContentLoaded();
        const notify = (key, newValue) => window.dispatchEvent(Object.assign(new Event('storage'), {
            key, newValue, storageArea: localStorage
        }));

        values.set('volume', '0.3');
        notify('volume', '0.3');
        assert.equal(localStorage.getItem('volume'), '0.3');
        values.delete('volume');
        notify('volume', null);
        assert.equal(localStorage.getItem('volume'), null);
        values.clear();
        notify(null, null);
        assert.equal(localStorage.getItem('video-quality'), null);
    });
}

for (const file of [...files, 'vaft/vaft-violentmonkey.user.js']) {
    for (const roll of ['MIDROLL', 'PREROLL']) {
        test('synthetic resilience: ' + file + ' keeps native playback when every ' + roll.toLowerCase() + ' backup has ads', async () => {
            const { context, messages } = harness(file, { fetch: async () => new Response() });
            const { url, stream } = registerStream(context);
            context.BackupPlayerTypes = ['site', 'popout', 'mobile_web', 'embed'];
            const tokens = [];
            context.getAccessToken = async (channel, type) => {
                tokens.push(type);
                return Response.json({ data: { streamPlaybackAccessToken: { signature: 'fixture', value: type } } });
            };
            const original = '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:100\n'
                + '#EXT-X-DATERANGE:CLASS="twitch-stitched-ad",TYPE="' + roll + '",X-TV-TWITCH-AD-POD-LENGTH="8"\n'
                + '#EXT-X-PART:DURATION=0.5,URI="https://fixture.invalid/native-part.m4s"\n'
                + '#EXTINF:2,ad\nhttps://fixture.invalid/native-ad.ts\n';
            const backup = original.replaceAll('/native-', '/backup-');
            const realFetch = async requestUrl => {
                if (new URL(requestUrl).hostname === 'usher.ttvnw.net') {
                    return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1920x1080,CODECS="avc1.4d4028",FRAME-RATE=60\nhttps://fixture.invalid/backup.m3u8\n');
                }
                return new Response(backup);
            };
            for (const path of ['native-ad.ts', 'native-part.m4s', 'unrelated-ad.ts']) {
                context.AdSegmentCache.set('https://fixture.invalid/' + path, Date.now());
            }

            assert.equal(await context.processM3U8(url, original, realFetch), original);
            assert.ok(tokens.includes('autoplay'));
            assert.equal(stream.NativeAdFallback, true);
            assert.equal(stream.ActiveBackupPlayerType, null);
            assert.equal(stream.LastCommittedBackupPlayerType, null);
            assert.equal(context.AdSegmentCache.has('https://fixture.invalid/native-ad.ts'), false);
            assert.equal(context.AdSegmentCache.has('https://fixture.invalid/native-part.m4s'), false);
            assert.equal(context.AdSegmentCache.has('https://fixture.invalid/unrelated-ad.ts'), true);
            assert.equal(context.AdSegmentCache.has('https://fixture.invalid/backup-ad.ts'), false);

            const probes = tokens.length;
            for (let poll = 0; poll < 8; poll++) {
                const next = original.replace(',TYPE="' + roll + '"', '').replace('native-ad.ts', 'next-ad.ts');
                assert.equal(await context.processM3U8(url, next, realFetch), next);
            }
            assert.equal(tokens.length, probes);
            assert.equal(messages.some(message => message.key === 'ReloadPlayer' || message.event === 'backup-selected'), false);

            for (let sequence = 101; sequence <= 103; sequence++) {
                const live = clean.replace('SEQUENCE:100', 'SEQUENCE:' + sequence);
                assert.equal(await context.processM3U8(url, live, realFetch), live);
            }
            assert.equal(stream.NativeAdFallback, false);
            assert.equal(stream.IsShowingAd, false);
        });
    }
}

for (const file of [...files, 'vaft/vaft-violentmonkey.user.js']) {
    test('synthetic resilience: ' + file + ' stops replaying an exhausted recovery segment', async () => {
        let now = 100000;
        const { context } = harness(file, { Date: class extends Date { static now() { return now; } } });
        const { url, stream } = registerStream(context);
        context.BackupPlayerTypes = [];
        context.PreferLowQualityBackup = false;
        const adOnly = clean.replace('#EXTINF:2.000,live',
            '#EXT-X-DATERANGE:CLASS="twitch-stitched-ad",TYPE="MIDROLL"\n#EXTINF:2.000,ad')
            .replace('/live.ts', '/native-ad.ts');
        const mixed = adOnly + '#EXTINF:2.000,live\nhttps://fixture.invalid/recovery.ts\n';

        await context.processM3U8(url, mixed, null);
        now += 1000;
        const cached = await context.processM3U8(url, adOnly, null);
        assert.match(cached, /recovery\.ts/);
        assert.equal(stream.NativeAdFallback, false);

        now += 500;
        await context.processM3U8(url, mixed, null);
        now += 500;
        assert.equal(await context.processM3U8(url, adOnly, null), adOnly,
            'use the playable native playlist once the unchanged recovery segment is exhausted');
        assert.equal(stream.NativeAdFallback, true);
        assert.equal(context.AdSegmentCache.has('https://fixture.invalid/native-ad.ts'), false);
    });

    test('synthetic resilience: ' + file + ' keeps playable 360p until the native ad break ends', async () => {
        let now = 100000;
        const { context, messages } = harness(file, {
            Date: class extends Date { static now() { return now; } },
            fetch: async () => new Response()
        });
        const { url, stream } = registerStream(context);
        context.BackupPlayerTypes = ['site'];
        const ad = clean.replace('#EXTINF:2.000,live',
            '#EXT-X-DATERANGE:CLASS="twitch-stitched-ad",TYPE="PREROLL"\n#EXTINF:2.000,ad');
        const markedAutoplay = ad.replace('/live.ts', '/autoplay-ad.ts');
        const autoplayTail = '#EXTINF:2,live\nhttps://fixture.invalid/360-a.ts\n#EXTINF:2,live\nhttps://fixture.invalid/360-b.ts\n';
        let autoplay = markedAutoplay;
        let site = ad;
        context.getAccessToken = async (channel, type) => Response.json({
            data: { streamPlaybackAccessToken: { signature: 'fixture', value: type } }
        });
        const realFetch = async requestUrl => {
            const request = new URL(requestUrl);
            if (request.hostname === 'usher.ttvnw.net') {
                const type = request.searchParams.get('token');
                const resolution = type === 'autoplay' ? '640x360' : '1920x1080';
                return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=' + resolution
                    + ',CODECS="avc1.4d4028",FRAME-RATE=60\nhttps://fixture.invalid/' + type + '.m3u8\n');
            }
            return new Response(request.pathname === '/autoplay.m3u8' ? autoplay : site);
        };
        assert.equal(await context.processM3U8(url, ad, realFetch), ad);
        assert.equal(stream.NativeAdFallback, true);

        now += 12001;
        autoplay += autoplayTail;
        const first360 = await context.processM3U8(url, ad, realFetch);
        assert.ok(first360.endsWith(autoplayTail), 'backup should contain the live 360p tail');
        assert.match(first360, /#EXT-X-MEDIA-SEQUENCE:101/);
        assert.doesNotMatch(first360, /autoplay-ad\.ts|stitched-ad/);
        assert.equal(stream.NativeAdFallback, false);

        site = clean;
        const nextTail = autoplayTail.replace('360-b.ts', '360-c.ts').replace('360-a.ts', '360-b.ts');
        autoplay = clean.slice(0, clean.indexOf('#EXTINF:')).replace('SEQUENCE:100', 'SEQUENCE:102') + nextTail;
        assert.equal(await context.processM3U8(url, ad, realFetch), autoplay);
        const selected = messages.filter(message => message.event === 'backup-selected');
        assert.deepEqual(selected.map(({ playerType, quality }) => [playerType, quality]),
            [['autoplay', '640x360'], ['autoplay', '640x360']]);
        assert.equal(messages.some(message => message.key === 'ReloadPlayer'), false);

        for (let sequence = 101; sequence <= 103; sequence++) {
            const native = clean.replace('SEQUENCE:100', 'SEQUENCE:' + sequence);
            assert.equal(await context.processM3U8(url, native, realFetch), native);
        }
        assert.equal(stream.IsShowingAd, false);
        assert.ok(messages.some(message => message.key === 'ReloadPlayer' && message.kind === 'early'));

        // A markerless ad-only autoplay poll must leave the clean site backup eligible.
        registerStream(context, {
            IsShowingAd: true,
            ActiveBackupPlayerType: 'autoplay',
            LastCommittedBackupPlayerType: 'autoplay'
        });
        autoplay = clean.replace(',live', ',ad').replace('/live.ts', '/autoplay-ad.ts');
        assert.equal(await context.processM3U8(url, ad, realFetch), site,
            'use the clean site backup when autoplay loses its live media');
    });

    test('synthetic resilience: ' + file + ' re-probes native fallback only after cooldown and accepts only live media', async () => {
        let now = 100000;
        const { context, messages } = harness(file, { Date: class extends Date { static now() { return now; } } });
        const { url, stream } = registerStream(context);
        context.BackupPlayerTypes = ['site'];
        const midroll = '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:100\n'
            + '#EXT-X-DATERANGE:CLASS="twitch-stitched-ad",TYPE="MIDROLL"\n'
            + '#EXTINF:2,ad\nhttps://fixture.invalid/native-ad.ts\n';
        const markerlessAd = clean.replace(',live', ',ad').replace('/live.ts', '/backup-ad.ts');
        const cleanBackup = clean.replace('/live.ts', '/backup-live.ts');
        let response = markerlessAd, probes = 0;
        context.getAccessToken = async () => {
            probes++;
            return Response.json({ data: { streamPlaybackAccessToken: { signature: 'fixture', value: 'fixture' } } });
        };
        const realFetch = async requestUrl => new URL(requestUrl).hostname === 'usher.ttvnw.net'
            ? new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1920x1080,CODECS="avc1.4d4028",FRAME-RATE=60\nhttps://fixture.invalid/backup.m3u8\n')
            : new Response(response);
        assert.equal(await context.processM3U8(url, midroll, realFetch), midroll);
        assert.ok(probes > 0, 'initial backup search should run');
        assert.equal(stream.NativeAdFallback, true);
        assert.equal(stream.LastCommittedBackupPlayerType, null, 'initial search must reject markerless ad media');
        assert.equal(messages.some(message => message.event === 'backup-selected'), false);
        probes = 0;
        assert.equal(await context.processM3U8(url, midroll, realFetch), midroll);
        assert.equal(probes, 0, 'cooldown must avoid repeated probes');
        now += 12001;
        assert.equal(await context.processM3U8(url, midroll, realFetch), midroll);
        assert.ok(probes > 0, 'native fallback should not lock out clean alternatives for the entire break');
        assert.equal(stream.NativeAdFallback, true);
        assert.equal(stream.LastCommittedBackupPlayerType, null, 'markerless ad is not a clean backup');
        response = cleanBackup;
        now += 12001;
        assert.equal(await context.processM3U8(url, midroll, realFetch), cleanBackup);
        assert.equal(stream.NativeAdFallback, false);
        assert.ok(stream.LastCommittedBackupPlayerType);
        assert.ok(messages.some(message => message.event === 'backup-selected'));
        assert.equal(stream.NativeAdUsedThisBreak, true);
    });

    test('synthetic resilience: ' + file + ' rotates bounded midroll probes and reports the types reached', async () => {
        let now = 100000;
        const logs = [];
        const { context, messages } = harness(file, {
            Date: class extends Date { static now() { return now; } },
            console: { log: line => logs.push(line) }
        });
        const { url, stream } = registerStream(context);
        context.BackupPlayerTypes = ['site', 'embed'];
        const ad = clean.replace('#EXTINF:2.000,live', '#EXT-X-DATERANGE:CLASS="twitch-stitched-ad",TYPE="MIDROLL"\n#EXTINF:2.000,ad');
        const backup = clean.replace('/live.ts', '/backup-live.ts');
        context.getAccessToken = async (channel, type) => {
            if (stream.NativeAdFallback && type !== 'embed') now += 1500;
            return Response.json({ data: { streamPlaybackAccessToken: { signature: 'fixture', value: type } } });
        };
        const realFetch = async requestUrl => {
            const request = new URL(requestUrl);
            if (request.hostname === 'usher.ttvnw.net') {
                return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1920x1080,CODECS="avc1.4d4028",FRAME-RATE=60\n'
                    + 'https://fixture.invalid/' + request.searchParams.get('token') + '.m3u8\n');
            }
            return new Response(stream.NativeAdFallback && request.pathname === '/embed.m3u8' ? backup : ad);
        };

        assert.equal(await context.processM3U8(url, ad, realFetch), ad);
        assert.equal(stream.NativeAdFallback, true);
        messages.length = 0;
        now += 12001;
        for (const type of ['autoplay', 'site']) {
            assert.equal(await context.processM3U8(url, ad, realFetch), ad);
            assert.match(logs.at(-1), new RegExp('Probed: ' + type + '$'), 'resume the rotation on the short retry cooldown');
            const probeCount = messages.filter(message => message.event === 'backup-attempt').length;
            now += 2999;
            assert.equal(await context.processM3U8(url, ad, realFetch), ad);
            assert.equal(messages.filter(message => message.event === 'backup-attempt').length, probeCount);
            now += 1;
        }
        assert.equal(await context.processM3U8(url, ad, realFetch), backup);
        assert.equal(stream.ActiveBackupPlayerType, 'embed');
        assert.deepEqual(messages.filter(message => message.event === 'backup-attempt').map(message => message.playerType),
            ['autoplay', 'site', 'embed']);
    });

    test('synthetic resilience: ' + file + ' retains a verified same-codec backup during enhanced midroll recovery', async () => {
        let now = 100000;
        const { context, messages } = harness(file, {
            Date: class extends Date { static now() { return now; } }
        });
        const { url, stream } = registerStream(context, { ModifiedM3U8: '#EXTM3U' });
        const hevc = 'hvc1.1.6.L93.B0';
        stream.Urls[url].Codecs = hevc;
        context.BackupPlayerTypes = ['site', 'embed'];
        context.PreferLowQualityBackup = false;
        const ad = clean.replace('#EXTINF:2.000,live', '#EXT-X-DATERANGE:CLASS="twitch-stitched-ad",TYPE="MIDROLL"\n#EXTINF:2.000,ad');
        const liveBackup = clean.replace('/live.ts', '/backup-live.ts');
        let backupsAreLive = false;
        context.getAccessToken = async (channel, type) => Response.json({
            data: { streamPlaybackAccessToken: { signature: 'fixture', value: type } }
        });
        const realFetch = async url => {
            const request = new URL(url);
            if (request.hostname === 'usher.ttvnw.net') {
                const type = request.searchParams.get('token');
                const codec = type === 'site' ? 'avc1.4d4028' : hevc;
                return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1920x1080,FRAME-RATE=60,CODECS="' + codec
                    + '"\nhttps://fixture.invalid/' + type + '.m3u8\n');
            }
            return new Response(backupsAreLive ? liveBackup : ad);
        };

        assert.equal(await context.processM3U8(url, ad, realFetch), ad);
        assert.equal(stream.NativeAdFallback, true);
        now += 12001;
        backupsAreLive = true;
        assert.equal(await context.processM3U8(url, ad, realFetch), liveBackup);
        assert.equal(stream.NativeAdFallback, false);
        assert.equal(stream.ActiveBackupPlayerType, 'embed');
        assert.equal(context.AdSegmentCache.has('https://fixture.invalid/backup-live.ts'), false);
        assert.equal(messages.find(message => message.event === 'backup-selected')?.playerType, 'embed');
    });

    test('synthetic resilience: ' + file + ' releases a held ad prefix without changing retained segment sequence', async () => {
        const { context } = harness(file);
        const { url, stream } = registerStream(context);
        context.LiveMarkerBreakEnd = true;
        const header = '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:100\n#EXT-X-DISCONTINUITY-SEQUENCE:7\n';
        const ad = '#EXT-X-DATERANGE:ID="stitched-ad-fixture",CLASS="twitch-stitched-ad",START-DATE="2026-01-01T00:00:00Z",DURATION=2\n';
        const liveMarker = '#EXT-X-DATERANGE:ID="return",CLASS="twitch-stream-source",STREAM-SOURCE="live",START-DATE="2026-01-01T00:00:02Z"\n';
        const prefix = '#EXT-X-DISCONTINUITY\n#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:00Z\n'
            + '#EXTINF:2,ad\nhttps://fixture.invalid/held-ad.ts\n';
        const tail = '#EXT-X-DISCONTINUITY\n#EXTINF:2,live\nhttps://fixture.invalid/live1.ts\n#EXTINF:2,live\nhttps://fixture.invalid/live2.ts\n';
        const held = header + ad + prefix + liveMarker + tail;
        const released = context.releaseHeldAdPlaylist(held);
        assert.ok(released);
        assert.match(released.text, /#EXT-X-MEDIA-SEQUENCE:101\n/);
        assert.match(released.text, /#EXT-X-DISCONTINUITY-SEQUENCE:8\n/);
        assert.ok(!released.text.includes('held-ad.ts'));
        assert.doesNotMatch(released.text, /#EXT-X-(?:DATERANGE|PROGRAM-DATE-TIME):/);
        assert.ok(released.text.includes('#EXT-X-DISCONTINUITY\n#EXTINF:2,live'));
        const liveTimestamp = '#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:02Z';
        const anchored = context.releaseHeldAdPlaylist(held.replace(tail, tail.replace('#EXTINF:2,live', liveTimestamp + '\n#EXTINF:2,live')));
        assert.ok(anchored.text.includes(liveTimestamp));
        assert.ok(anchored.text.includes(liveMarker));
        assert.equal(context.releaseHeldAdPlaylist(held.replace('#EXTINF:2,live\nhttps://fixture.invalid/live2.ts\n', '')), null);
        assert.equal(context.releaseHeldAdPlaylist(held.replace('#EXTINF:2,ad', '#EXT-X-MAP:URI="init.mp4"\n#EXTINF:2,ad')), null);
        const failFetch = async () => { throw Error('unexpected backup fetch'); };
        const output = await context.processM3U8(url, held, failFetch);
        assert.equal(output, released.text);
        assert.ok(context.AdSegmentCache.has('https://fixture.invalid/held-ad.ts'));
        const markerless = header + prefix + tail;
        const otherUrl = 'https://fixture.invalid/other-rendition.m3u8';
        stream.Urls[otherUrl] = { ...stream.Urls[url], Resolution: '1280x720' };
        context.StreamInfosByUrl[otherUrl] = stream;
        assert.equal(await context.processM3U8(otherUrl, clean, failFetch), clean);
        const next = await context.processM3U8(url, markerless, failFetch);
        assert.match(next, /#EXT-X-MEDIA-SEQUENCE:101\n/);
        assert.ok(!next.includes('held-ad.ts'));
        const adPart = '#EXT-X-PART:DURATION=0.5,URI="https://fixture.invalid/held-ad-part.m4s"\n';
        const livePart = adPart.replace('held-ad-part', 'live-part');
        const preload = '#EXT-X-PRELOAD-HINT:TYPE=PART,URI="https://fixture.invalid/next-part.m4s"\n';
        const withParts = markerless.replace('#EXTINF:2,ad', adPart + '#EXTINF:2,ad')
            .replace('#EXTINF:2,live', livePart + '#EXTINF:2,live') + preload;
        const lowLatency = await context.processM3U8(url, withParts, failFetch);
        assert.match(lowLatency, /#EXT-X-MEDIA-SEQUENCE:101\n/);
        assert.match(lowLatency, /#EXT-X-DISCONTINUITY-SEQUENCE:8\n/);
        assert.ok(!lowLatency.includes('held-ad'));
        assert.ok(lowLatency.includes(livePart));
        assert.ok(lowLatency.includes(preload));
        const unknown = markerless.replace('held-ad.ts', 'new-ad.ts');
        assert.equal(context.releaseHeldAdPlaylist(unknown, stream.EarlyReleaseHeldUrlsByPlaylist.get(url)), null);
    });
}
