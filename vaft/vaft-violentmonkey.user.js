// ==UserScript==
// @name         TwitchAdSolutions (vaft - Violentmonkey test)
// @namespace    https://github.com/ryanbr/TwitchAdSolutions
// @version      68.5.66
// @description  Multiple solutions for blocking Twitch ads (vaft)
// @updateURL    https://github.com/rrro0orrr/TwitchAdSolutions/raw/master/vaft/vaft.user.js
// @downloadURL  https://github.com/rrro0orrr/TwitchAdSolutions/raw/master/vaft/vaft.user.js
// @author       https://github.com/cleanlock/VideoAdBlockForTwitch#credits
// @match        *://*.twitch.tv/*
// @run-at       document-start
// @inject-into  page
// @grant        none
// ==/UserScript==
(function() {
    // Skip injection in nested frames that aren't legitimate Twitch embed contexts.
    // Twitch's main channel page has 5+ hidden cross-origin iframes (auth, analytics,
    // ad SDK, etc.) and userscript managers / uBO inject into all matching ones. Each
    // becomes a racing vaft instance that fights for player control. Only the top frame
    // hosts the player on twitch.tv/CHANNEL; nested auxiliary frames are noise.
    // Allow-list for nested-frame injection: Twitch's three documented embed contexts
    // (https://dev.twitch.tv/docs/embed/video-and-clips/) — preserves Twitch streams
    // embedded on third-party sites where vaft runs in an iframe whose parent is on
    // a different origin.
    // Use window.frameElement to detect nested frames — null on top frame, the iframe
    // element on a same-origin nested frame, throws on a cross-origin nested frame.
    // More reliable than 'window !== window.top' because Tampermonkey wraps window in a
    // proxy where the strict comparison can return true even on the top frame.
    let _isNested = false;
    try { _isNested = window.frameElement !== null; } catch (_e) { _isNested = true; }
    if (_isNested) {
        const _host = document.location.hostname;
        const _isEmbedContext = _host === 'player.twitch.tv' || _host === 'embed.twitch.tv' || document.location.pathname.startsWith('/embed/');
        if (!_isEmbedContext) {
            console.log('[AD DEBUG] vaft skipped — nested frame on ' + _host + document.location.pathname + ' (not a Twitch embed). If you see this on twitch.tv/CHANNEL top frame, please report.');
            return;
        }
    }
    // Skip injection on the Twitch clip editor — clips.twitch.tv host or /<channel>/clip/<slug> path.
    // Our fetch/Worker hooks and buffer monitor are aimed at the live channel player; on the
    // clip editor's seekable preview they have no ads to act on and have caused the preview
    // to freeze when the user drags the trim range. (Sync'd with TTV-AB v6.4.9.)
    {
        const _clipHost = document.location.hostname;
        const _clipPath = document.location.pathname || '';
        if (_clipHost === 'clips.twitch.tv' || /^\/[^/]+\/clip\/[^/]+/.test(_clipPath)) {
            console.log('[AD DEBUG] vaft skipped — clip editor page (' + _clipHost + _clipPath + ').');
            return;
        }
    }
    'use strict';
    const ourTwitchAdSolutionsVersion = 151;// Used to prevent conflicts with outdated versions of the scripts
    const TAS_INSTALL_METHOD = 'Violentmonkey';
    console.log('[AD DEBUG] TwitchAdSolutions vaft v' + ourTwitchAdSolutionsVersion + ' loading');
    if (typeof window.twitchAdSolutionsVersion !== 'undefined' && window.twitchAdSolutionsVersion >= ourTwitchAdSolutionsVersion) {
        console.log('[AD DEBUG] CONFLICT: vaft v' + ourTwitchAdSolutionsVersion + ' skipped — another script already active (v' + window.twitchAdSolutionsVersion + '). Remove duplicate scripts.');
        return;
    }
    window.twitchAdSolutionsVersion = ourTwitchAdSolutionsVersion;
    // Configuration and state shared between window and worker scopes
    function declareOptions(scope) {
        // 'twitch-stitched' catches the twitch-stitched-* DATERANGE class family
        // (-ad, -mid, -pod, etc.) without requiring an exact -ad suffix. Twitch-
        // prefixed so we don't re-introduce the PR #120 false-positive from bare
        // 'stitched' substring match. The specific twitch-stitched-ad DATERANGE
        // marker is a subset of this prefix.
        scope.AdSignifiers = ['stitched-ad', 'EXT-X-CUE-OUT', 'twitch-stitched'];
        // Captured clean playlists commonly carry twitch-maf-ad and twitch-trigger; these classes do not identify an ad break.
        // DATERANGE classes confirmed as session/source metadata over weeks of field
        // observation — surface as "candidates" otherwise. Filtered out by the candidate
        // logger so the diagnostic stays focused on genuinely new markers.
        scope.KnownNonAdSignifiers = ['twitch-session', 'twitch-stream-source', 'twitch-ad-quartile', 'twitch-assignment', 'twitch-maf-ad', 'twitch-trigger'];
        scope.AdSegmentURLPatterns = ['/adsquared/', '/_404/', '/processing'];
        // Precompiled regexes shared across the stripAdSegments hot path. Declared
        // here (serialized into the worker blob with declareOptions) so literals
        // inside the per-line strip loop don't recompile on every iteration — for
        // a 100-line m3u8 at ~2 polls/sec during an ad break, hoisting the URL
        // rewrite alone saves ~200 regex compilations per second.
        scope.TwitchAdUrlRewriteRegex = /(X-TV-TWITCH-AD(?:-[A-Z]+)*-URLS?=")[^"]*(")/g;
        scope.UriAttributeRegex = /URI="([^"]+)"/;
        scope.ClientID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
        scope.PlayerRecoveryTimeout = 6000;
        scope.PlayerRecoveryPollInterval = 150;
        scope.BackupRequestTimeout = 4000;
        scope.BackupSearchTimeout = 8000;
        scope.BackupRetryDelay = 3000;
        scope.BackupPlayerTypes = [
            // Twitch GQL observed a clean 'site-PS4' token when web candidates failed.
            'site-PS4',
            // Order matters: first clean type wins. 'embed' moved to end — field-observed
            // Twitch returns GQL 'server error' for streamPlaybackAccessToken on embed when
            // requested from twitch.tv origin, wasting ~200-400ms per break as first-try.
            // Kept in case it ever succeeds on some channel/user combo.
            'site',//Source
            'popout',//Source
            'mobile_web',//Mobile
            'embed',//Source (unreliable — see note above)
            // 'autoplay' (360p) removed: when committed as cycle backup, the player gets stuck
            // in an endless loading circle after the CSAI-only path releases the backup —
            // autoplay variants don't transition cleanly back to main stream variants.
        ];
        scope.PrerollOnlyBackupPlayerTypes = ['site-PS4'];
        scope.FallbackPlayerType = 'site';// was 'embed' — site is more reliable when all Source types end up ad-laden
        scope.ForceAccessTokenPlayerType = 'popout';
        scope.PreferLowQualityBackup = true;// Hybrid safety net for SSAI-heavy breaks: sticky escape hatch (fires after ~8s stuck in all-stripped state) + autoplay (360p) as last-resort backup when all Source types are ad-laden. Default on; set twitchAdSolutions_preferLowQualityBackup=false to disable.
        scope.FastAutoplayFirstTry = true;// When the prior break committed autoplay-via-escape-hatch, prepend autoplay (360p) to position 0 of playerTypesToTry on the next break — autoplay wins on first probe (~340ms) instead of cycling through 4 Source types (~1.5-2s). Auto-resets when a Source-tier type wins (channel recovered), so quality returns to full automatically if Twitch ever brings back non-ad-laden Source backups. Default on as of v67.1.0 — field data (project_all_channels_csai_only_marked) confirms every observed channel exhausts Source-tier on every break. Opt-out via localStorage twitchAdSolutions_fastAutoplayFirstTry=false.
        scope.BackupSwapFirst = true;// On ad detect, immediately swap to a backup player-type m3u8 (TTV-AB-style). Avoids MediaSource mixing from strip activity — fewer loading circles in field. Cost: extra fetches on every ad break. Default on; set twitchAdSolutions_backupSwapFirst=false to disable.
        scope.LiveMarkerBreakEnd = false;// Opt in with twitchAdSolutions_liveMarkerBreakEnd=true to end a break once Twitch marks live content behind its held ad block
        scope.DisableAdSpoofing = true;// Default OFF (was ON through v68.2.0). The always-100%-watched + audible + visible spoof beacon pattern may itself fingerprint as anomalous and trigger detection escalation (CSAI reaching the committed backup) — observed correlation in field + TTV-AB maintainer hypothesis. Spoof-accepted (no GQL rejection) does NOT prove not-fingerprinted; Twitch can 200-OK while using the beacon pattern as silent detection input. Opt in by setting twitchAdSolutions_disableAdSpoofing=false to re-enable the GQL ad-tracking beacons (video_ad_impression, video_ad_quartile_complete x 4, video_ad_pod_complete).
        scope.RecoverFromSilentMute = true;// On hard reload, if the element is already muted but vaft has successfully unmuted at any point earlier this session, treat it as a silent Twitch re-mute and recover via the backstop. Default on; set twitchAdSolutions_recoverFromSilentMute=false to disable (useful for users who deliberately mute mid-session).
        scope.BlockClientSideAds = true;// Fail client-side ad requests (edge.ads.twitch.tv, vaes.amazon-adsystem.com) and strip the twitch-maf-ad DATERANGE that cues them. These ads play as a separate video outside the m3u8, so stripping and backup swaps never touch them. Set twitchAdSolutions_blockClientSideAds=false to turn it OFF.
        scope.DisablePostBreakWedge = false;// Post-break video-wedge recovery (mirrors GosuDRM/TTV-AB _checkPostBreakWedge, v12.0.0). Detects "audio running, video frozen" after an ad break — playhead advancing while the decoder emits no new frames — via getVideoPlaybackQuality().totalVideoFrames, which the currentTime-based freeze checks can't see. Default on. Set twitchAdSolutions_disablePostBreakWedge=true to turn it OFF.
        scope.DisableOfflineGuard = false;// Skip reload-based recovery while offline; set twitchAdSolutions_disableOfflineGuard=true to disable the guard.
        scope.SkipPlayerReloadOnHevc = false;// If true this will skip player reload on streams which have 2k/4k quality (if you enable this and you use the 2k/4k quality setting you'll get error #4000 / #3000 / spinning wheel on chrome based browsers). Despite the name, gates BOTH enhanced families (HEVC and AV1) since v68.5.3.
        scope.AlwaysReloadPlayerOnAd = false;// Always pause/play when entering/leaving ads
        scope.ReloadPlayerAfterAd = true;// After the ad finishes do a player reload instead of pause/play
        scope.ReloadCooldownSeconds = 30;// Minimum seconds between reloads — breaks CSAI cascades triggered by reload
        scope.DisableReloadCap = false;// If true, buffer monitor reloads unlimited times (pre-v47 behavior, risk of cascade)
        scope.DriftCorrectionRate = 1.1;// Playback rate for catching up to live edge after reload (0 = disable drift correction)
        scope.EarlyReloadPollThreshold = 3;// Number of consecutive all-stripped polls before triggering early reload (each poll ~2s, so 3 = ~6s, 5 = ~10s, 10 = ~20s; 0 = disable). Lowered from 5 to 3 to match the testing variant — field reports indicate faster early-reload recovers heavier SSAI breaks more cleanly. Override via localStorage twitchAdSolutions_earlyReloadPollThreshold.
        scope.PinBackupPlayerType = true;// Remember which backup player type worked and try it first on next ad break
        scope.PlayerReloadMinimalRequestsTime = 1500;
        scope.HasTriggeredPlayerReload = false;
        scope.DiscardStreamSessionUntil = 0;// Main thread asked for a fresh stream session on the next master request
        scope.ActiveStreamInfo = null;
        scope.MasterRequestSequence = 0;
        scope.StreamSessionSequence = 0;
        scope.StreamInfos = Object.create(null);
        scope.StreamInfosByUrl = Object.create(null);
        scope.GQLDeviceID = null;
        scope.ClientVersion = null;
        scope.ClientSession = null;
        scope.ClientIntegrityHeader = null;
        scope.AuthorizationHeader = undefined;
        scope.SimulatedAdsDepth = 0;
        scope.PlayerBufferingFix = true;// If true this will pause/play the player when it gets stuck buffering
        scope.PlayerBufferingDelay = 600;// How often should we check the player state (in milliseconds)
        scope.PlayerBufferingSameStateCount = 3;// How many times of seeing the same player state until we trigger pause/play (it will only trigger it one time until the player state changes again)
        scope.PlayerBufferingDangerZone = 0.5;// Lowered 1 → 0.5: at the live edge with thin-but-functional buffer (~0.7-0.95s), the AND check (positionFrozen + bufferDuration < DangerZone) was firing on real momentary stalls — but the pause/play "fix" interacts badly with Twitch's playback-monitor (snaps to "buffered region 0.04xxx"), creating a self-sustaining cascade where each fix degrades currentTime. Lower threshold confines firing to truly-drained buffer states (<0.5s) where intervention is unambiguously needed.
        scope.PlayerBufferingDoPlayerReload = false;// If true this will do a player reload instead of pause/play (player reloading is better at fixing the playback issues but it takes slightly longer)
        scope.PlayerBufferingMinRepeatDelay = 8000;// Minimum delay (in milliseconds) between each pause/play (this is to avoid over pressing pause/play when there are genuine buffering problems)
        scope.PlayerBufferingPrerollCheckEnabled = false;// Enable this if you're getting an immediate pause/play/reload as you open a stream (which is causing the stream to take longer to load). One problem with this being true is that it can cause the player to get stuck in some instances requiring the user to press pause/play
        scope.PlayerBufferingPrerollCheckOffset = 5;// How far the stream need to move before doing the buffering mitigation (depends on PlayerBufferingPrerollCheckEnabled being true)
        scope.V2API = false;
        scope.IsAdStrippingEnabled = true;
        scope.AdSegmentCache = new Map();
        scope.AllSegmentsAreAdSegments = false;
        scope.StreamInfoMaxAgeMs = 30 * 60 * 1000;
    }
    // Drops streams the player has left: not polled for StreamInfoMaxAgeMs while another stream in this
    // worker was. Age alone is not enough. A paused player polls nothing but keeps its variant URLs and
    // resumes with them; pruning that stream left the URLs unknown to processM3U8, which then passed the
    // playlist through unfiltered (ad on resume after a long pause). Worker-serialized.
    function pruneStreamInfos() {
        const now = Date.now();
        let newestSeenAt = 0;
        for (const channelName in StreamInfos) {
            const seenAt = StreamInfos[channelName] && StreamInfos[channelName].LastSeenAt;
            if (seenAt > newestSeenAt) {
                newestSeenAt = seenAt;
            }
        }
        // A stale stream can only be older than a stream seen within the window, so this means "another stream is in use"
        const anotherStreamActive = newestSeenAt > 0 && (now - newestSeenAt) <= StreamInfoMaxAgeMs;
        for (const channelName in StreamInfos) {
            const streamInfo = StreamInfos[channelName];
            const malformed = !streamInfo || !streamInfo.LastSeenAt;
            if (malformed || ((now - streamInfo.LastSeenAt) > StreamInfoMaxAgeMs && anotherStreamActive)) {
                if (streamInfo && streamInfo.Urls) {
                    for (const url in streamInfo.Urls) {
                        delete StreamInfosByUrl[url];
                    }
                }
                delete StreamInfos[channelName];
            }
        }
    }
    // Creates a new StreamInfo with the full field shape declared up-front.
    // When adding a new streamInfo field, declare it here with an appropriate
    // zero value so the complete shape is visible in one place.
    function createStreamInfo(channelName, encodingsM3u8, usherParams) {
        return {
            // Identity / lifecycle
            ChannelName: channelName,
            SessionId: ++StreamSessionSequence,
            PlaylistRequestSequence: 0,
            LastPlaylistRequest: new Map(),
            LastProcessedPlaylist: new Map(),
            ProcessingQueue: Promise.resolve(),
            LastSeenAt: Date.now(),
            EncodingsM3U8: encodingsM3u8,
            UsherParams: usherParams,
            // Resolutions / URL map
            Urls: Object.create(null),// xxx.m3u8 -> { Resolution: "284x160", FrameRate: 30.0 }
            ResolutionList: [],
            RequestedAds: new Set(),
            SpoofedAdIds: new Set(),// notifyAdComplete: stitched-ad IDs already spoofed this break (multi-poll dedup). Cleared at break end.
            // Modified m3u8 state
            ModifiedM3U8: null,
            IsUsingModifiedM3U8: false,
            // Ad-break state
            IsShowingAd: false,
            IsMidroll: false,
            AdBreakStartedAt: 0,
            PodLength: 1,
            HasConfirmedAdAttrs: false,
            AdSegmentsSeenThisBreak: false,// Non-live playlist segments observed during the current break
            CleanPlaylistCount: 0,
            LastCandidateCleanAt: 0,
            LastCleanSequence: null,
            LastCleanSignature: null,
            HasAdvancedCleanPlaylist: false,
            PendingAdEndAt: 0,// Timestamp of first clean poll seen this break — drives the bounce-tolerant max-wait escalation gate (TTV-AB v6.6.7 #1/#4)
            AdEndBounceCount: 0,// Count of ad-marker bounces while PendingAdEndAt is alive — telemetry only
            ConsecutiveZeroStripBreaks: 0,
            NativeAdFallback: false,
            NativeAdRetryAt: 0,
            NativeAdRetryIndex: 0,
            NativeAdUsedThisBreak: false,
            EarlyReleaseHeldUrlsByPlaylist: new Map(),
            CsaiOnlyThisBreak: false,
            // Strip state
            IsStrippingAdSegments: false,
            NumStrippedAdSegments: 0,
            RecoverySegments: [],
            RecoverySegmentsAt: 0,
            RecoveryM3U8: null,
            RecoveryStartSeq: undefined,// Original media sequence of the first cached live segment
            FreezeStartedAt: 0,
            ConsecutiveAllStrippedPolls: 0,
            TotalAllStrippedPolls: 0,
            // Clean playlist snapshot for all-stripped recovery (mirrors TTV-AB)
            LastCleanNativeM3U8: null,
            LastCleanNativePlaylistAt: 0,
            // Backup player type cycling
            BackupRetryAt: 0,
            BackupEncodingsM3U8Cache: [],
            ActiveBackupPlayerType: null,
            PinnedBackupPlayerType: null,
            LastCommittedBackupPlayerType: null,
            FailedBackupPlayerTypes: new Map(),// Map<playerType, timestamp> — failures expire after 15s for retry
            LoggedBackupAdsByType: null,// lazy-init to Set on first "backup has ads" log
            CycleRescuedThisBreak: false,
            LoggedCodecMismatchThisBreak: false,
            LoggedCodecUnknownThisBreak: false,
            // Early reload
            EarlyReloadCount: 0,
            EarlyReloadAtPoll: 0,
            EarlyReloadTriggered: false,
            EarlyReloadAwaitingResult: false,
            // Hybrid-mode state (PreferLowQualityBackup)
            EscapeHatchFired: false,
            LastBreakUsedEscapeHatch: false,// FastAutoplayFirstTry: set when a break commits autoplay via PreferLowQualityBackup escape hatch (= all 4 Source types contaminated this break). Read at next break's backup-search entry to prepend autoplay first. Reset when a Source-tier type wins (channel recovered).
            FastAutoplayConsecutive: 0,// Count of consecutive breaks won by fast-autoplay without testing Source-tier. Triggers periodic re-probe to detect channel recovery (Twitch reversing CSAI delivery). Reset when full Source-tier probe runs or Source-tier wins.
            // Reload cooldown
            LastPlayerReload: 0,
            ReloadTimestamps: [],
            // Diagnostic flags (once-per-session)
            HasCheckedUnknownTags: false,
            HasLoggedAdAttributes: false,
            HasLoggedUnknownSignifiers: false,
            LoggedOfflineTransition: false,// Detection diagnostic: set when m3u8 transitions to offline-shape mid-session.
            ConsecutiveTokenFetchFailures: 0,// Detection diagnostic: counter for consecutive failed access-token fetches across player types. Logged at threshold, reset on success.
            LoggedTokenFailureStreak: false,// Once-per-streak guard for the threshold log.
        };
    }
    function maskAsNative(fn, name) {
        fn.toString = () => 'function ' + name + '() { [native code] }';
        return fn;
    }
    // CSAI ad-request counters, keyed by type and split on whether a detected ad break was in
    // progress. The no-break tally is the point: an ad served while the m3u8 carried no markers
    // is one vaft never sees — nothing stripped, no backup searched, nothing else in the log.
    // The previous once-per-session latch could not surface that at all.
    // Main-thread CSAI request classifier for counting/logging. Compares the parsed hostname
    // instead of a URL substring, so query strings or look-alike hosts cannot match.
    function isCsaiAdServerUrl(url) {
        try {
            const host = new URL(String(url), 'https://www.twitch.tv/').hostname;
            return host === 'edge.ads.twitch.tv' || host === 'amazon-adsystem.com' || host.endsWith('.amazon-adsystem.com');
        } catch {
            return false;
        }
    }
    const csaiRequestCounts = Object.create(null);
    function countCsaiRequest(csaiType, transport, blocked) {
        const inBreak = playerBufferState.inAdBreak === true;
        const c = csaiRequestCounts[csaiType] || (csaiRequestCounts[csaiType] = { inBreak: 0, noBreak: 0 });
        const n = inBreak ? ++c.inBreak : ++c.noBreak;
        // First, then every 10th. Both totals and the channel ride on every line so a dump
        // spanning several channels reads as a ratio without the whole session in hand.
        if (n !== 1 && n % 10 !== 0) { return; }
        const chan = playerBufferState.channelName ? ' on ' + playerBufferState.channelName : '';
        const passReason = BlockClientSideAds ? 'outside CSAI blocking rules' : 'blockClientSideAds is off';
        console.log('[AD DEBUG] CSAI ad request (' + transport + ') — type: ' + csaiType + chan
            + (inBreak ? ' during a detected break' : ' with NO break detected')
            + (blocked ? ' — BLOCKED' : ' — let through (' + passReason + ')')
            + ' | this type so far: ' + c.noBreak + ' outside breaks, ' + c.inBreak + ' during breaks'
            + (n === 1 ? ' (client-side insertion, not visible in the m3u8; home-page ads also report bp=midroll)' : ''));
    }
    let isActivelyStrippingAds = false;
    let localStorageHookFailed = false;
    const twitchWorkers = [];
    let cachedRootNode = null;// Cached #root DOM element (never changes in React SPAs)
    let cachedPlayerRootDiv = null;// Cached .video-player element
    // One-shot flags for overlay-hide logs. Twitch's React tree re-mounts SDA
    // wrappers and ad-break cards constantly during an ad break, so the
    // hide-and-log fires hundreds of times. Log the first occurrence of each
    // hide type per page load, then stay silent — the hide itself still runs
    // on every tick via dataset-based dedup.
    let loggedSdaHide = false;
    // Strings used to detect and handle conflicting Twitch worker overrides (e.g. TwitchNoSub)
    const workerStringConflicts = [
        'twitch',
        'isVariantA'// TwitchNoSub
    ];
    const workerStringReinsert = [
        'isVariantA',// TwitchNoSub (prior to (0.9))
        'besuper/',// TwitchNoSub (0.9)
        '${patch_url}'// TwitchNoSub (0.9.1)
    ];
    // Walk the Worker prototype chain and remove conflicting overrides
    function getCleanWorker(worker) {
        let root = null;
        let parent = null;
        let proto = worker;
        while (proto) {
            const workerString = proto.toString();
            if (workerStringConflicts.some((x) => workerString.includes(x))) {
                if (parent !== null) {
                    // Another extension may have frozen Worker.prototype or set non-configurable
                    // [[Prototype]]; setPrototypeOf throws TypeError in that case. Catch per-link
                    // so a single foreign-frozen ring doesn't abort the whole chain walk.
                    try { Object.setPrototypeOf(parent, Object.getPrototypeOf(proto)); } catch {}
                }
            } else {
                if (root === null) {
                    root = proto;
                }
                parent = proto;
            }
            proto = Object.getPrototypeOf(proto);
        }
        return root;
    }
    function getWorkersForReinsert(worker) {
        const result = [];
        let proto = worker;
        while (proto) {
            const workerString = proto.toString();
            if (workerStringReinsert.some((x) => workerString.includes(x))) {
                result.push(proto);
            }
            proto = Object.getPrototypeOf(proto);
        }
        return result;
    }
    function reinsertWorkers(worker, reinsert) {
        let parent = worker;
        for (let i = 0; i < reinsert.length; i++) {
            // Per-link try-catch: a foreign extension that froze a single proto entry
            // shouldn't break the whole reinsertion chain. Skip the failing link, keep going.
            try { Object.setPrototypeOf(reinsert[i], parent); } catch {}
            parent = reinsert[i];
        }
        return parent;
    }
    function isValidWorker(worker) {
        const workerString = worker.toString();
        const hasConflict = workerStringConflicts.some((x) => workerString.includes(x));
        const hasReinsert = workerStringReinsert.some((x) => workerString.includes(x));
        if (hasConflict && !hasReinsert) {
            console.log('[AD DEBUG] Worker rejected — conflict string found: ' + workerStringConflicts.filter((x) => workerString.includes(x)).join(', '));
        }
        return !hasConflict || hasReinsert;
    }
    // Replace window.Worker to intercept Twitch's video worker and inject ad-blocking logic
    let injectedBlobUrl = null;
    let originalRevokeObjectURL = null;
    // Unhooked Worker constructor for vaft's own helper workers (background-freeze ticker). Its blob URL has the
    // twitch.tv origin, so the hooked constructor would wrap it as a Twitch video worker.
    let unhookedWorker = null;
    function hookWindowWorker() {
        // Prevent Twitch from revoking our injected worker blob URL
        if (!URL.revokeObjectURL.__tasMasked) {
            originalRevokeObjectURL = URL.revokeObjectURL;
            URL.revokeObjectURL = maskAsNative(function(url) {
                if (url === injectedBlobUrl) return;
                return originalRevokeObjectURL.call(this, url);
            }, 'revokeObjectURL');
            URL.revokeObjectURL.__tasMasked = true;
        }
        const reinsert = getWorkersForReinsert(window.Worker);
        const cleanWorker = getCleanWorker(window.Worker) || window.Worker;
        if (!unhookedWorker) unhookedWorker = cleanWorker;
        const newWorker = class Worker extends cleanWorker {
            constructor(twitchBlobUrl, options) {
                let isTwitchWorker = false;
                try {
                    isTwitchWorker = new URL(twitchBlobUrl).origin.endsWith('.twitch.tv');
                } catch {}
                if (!isTwitchWorker) {
                    super(twitchBlobUrl, options);
                    console.log('[AD DEBUG] Non-Twitch worker skipped: ' + twitchBlobUrl);
                    return;
                }
                // Pre-check: verify we can fetch the worker JS before injecting
                let prefetchedWorkerJs = null;
                try { prefetchedWorkerJs = getWasmWorkerJs(twitchBlobUrl); } catch {}
                if (!prefetchedWorkerJs) {
                    super(twitchBlobUrl, options);
                    console.log('[AD DEBUG] Failed to fetch worker JS — falling back to unmodified worker');
                    return;
                }
                // Blob already carries our hooks: re-injecting would install
                // hookWorkerFetch twice and double-process every m3u8 response.
                // Reuse it as-is, but still register below so its messages are heard.
                const alreadyHooked = prefetchedWorkerJs.includes('hookWorkerFetch');
                const newBlobStr = `
                    const pendingFetchRequests = new Map();
                    ${isClientSideAdRequestUrl.toString()}
                    ${stripClientSideAdMarkers.toString()}
                    ${getDeclaredAdWindow.toString()}
                    ${getLiveMarkerAdOver.toString()}
                    ${hasAdTags.toString()}
                    ${getMatchedAdSignifiers.toString()}
                    ${notifyAdComplete.toString()}
                    ${serveNativeAd.toString()}
                    ${isCleanAdBackup.toString()}
                    ${releaseHeldAdPlaylist.toString()}
                    ${stripAdSegments.toString()}
                    ${resolvePlaylistUrls.toString()}
                    ${videoCodecFamily.toString()}
                    ${getStreamUrlForResolution.toString()}
                    ${processM3U8.toString()}
                    ${processStreamPlaylist.toString()}
                    ${resetAdEndTracking.toString()}
                    ${triggerEarlyReloadIfNeeded.toString()}
                    ${postStreamMessage.toString()}
                    ${hookWorkerFetch.toString()}
                    ${declareOptions.toString()}
                    ${fetchPlaylist.toString()}
                    ${parseBackupCandidate.toString()}
                    ${getAccessToken.toString()}
                    ${gqlRequest.toString()}
                    ${parseAttributes.toString()}
                    ${getWasmWorkerJs.toString()}
                    ${getServerTimeFromM3u8.toString()}
                    ${replaceServerTimeInM3u8.toString()}
                    ${pruneStreamInfos.toString()}
                    ${createStreamInfo.toString()}
                    const workerString = getWasmWorkerJs('${twitchBlobUrl.replaceAll("'", "%27")}');
                    declareOptions(self);
                    if (!self.__tasPruneInterval) {
                        self.__tasPruneInterval = setInterval(pruneStreamInfos, 5 * 60 * 1000);
                    }
                    ReloadPlayerAfterAd = ${ReloadPlayerAfterAd};
                    ReloadCooldownSeconds = ${ReloadCooldownSeconds};
                    DisableReloadCap = ${DisableReloadCap};
                    EarlyReloadPollThreshold = ${EarlyReloadPollThreshold};
                    PinBackupPlayerType = ${PinBackupPlayerType};
                    PreferLowQualityBackup = ${PreferLowQualityBackup};
                    FastAutoplayFirstTry = ${FastAutoplayFirstTry};
                    BackupSwapFirst = ${BackupSwapFirst};
                    LiveMarkerBreakEnd = ${LiveMarkerBreakEnd};
                    DisableAdSpoofing = ${DisableAdSpoofing};
                    BlockClientSideAds = ${BlockClientSideAds};
                    ForceAccessTokenPlayerType = ${JSON.stringify(ForceAccessTokenPlayerType ?? '')};
                    GQLDeviceID = ${GQLDeviceID ? JSON.stringify(GQLDeviceID) : null};
                    AuthorizationHeader = ${AuthorizationHeader ? JSON.stringify(AuthorizationHeader) : undefined};
                    ClientIntegrityHeader = ${ClientIntegrityHeader ? JSON.stringify(ClientIntegrityHeader) : null};
                    ClientVersion = ${ClientVersion ? JSON.stringify(ClientVersion) : null};
                    ClientSession = ${ClientSession ? JSON.stringify(ClientSession) : null};
                    self.addEventListener('message', function(e) {
                        if (e.data.key == 'UpdateClientVersion') {
                            ClientVersion = e.data.value;
                        } else if (e.data.key == 'UpdateClientSession') {
                            ClientSession = e.data.value;
                        } else if (e.data.key == 'UpdateClientId') {
                            ClientID = e.data.value;
                        } else if (e.data.key == 'UpdateDeviceId') {
                            GQLDeviceID = e.data.value;
                        } else if (e.data.key == 'UpdateClientIntegrityHeader') {
                            ClientIntegrityHeader = e.data.value;
                        } else if (e.data.key == 'UpdateAuthorizationHeader') {
                            AuthorizationHeader = e.data.value;
                        } else if (e.data.key == 'FetchResponse') {
                            const responseData = e.data.value;
                            if (pendingFetchRequests.has(responseData.id)) {
                                const { resolve, reject, timeoutId } = pendingFetchRequests.get(responseData.id);
                                clearTimeout(timeoutId);
                                pendingFetchRequests.delete(responseData.id);
                                if (responseData.error) {
                                    reject(new Error(responseData.error));
                                } else {
                                    try {
                                        // Empty strings are bodies too; these statuses require null.
                                        const nullBodyStatus = responseData.status === 204 || responseData.status === 205 || responseData.status === 304;
                                        const response = new Response(nullBodyStatus ? null : responseData.body, {
                                            status: responseData.status,
                                            statusText: responseData.statusText,
                                            headers: responseData.headers
                                        });
                                        // IVS validates response metadata that the constructor cannot set.
                                        Object.defineProperty(response, 'url', { value: responseData.url || '', configurable: true });
                                        Object.defineProperty(response, 'redirected', { value: !!responseData.redirected, configurable: true });
                                        Object.defineProperty(response, 'type', { value: responseData.type || 'basic', configurable: true });
                                        resolve(response);
                                    } catch (error) {
                                        reject(error);
                                    }
                                }
                            }
                        } else if (e.data.key == 'TriggeredPlayerReload') {
                            HasTriggeredPlayerReload = true;
                        } else if (e.data.key == 'DiscardStreamSession') {
                            // Recovery on the cached session timed out. Bounded so an unused request
                            // cannot reset an unrelated later session.
                            DiscardStreamSessionUntil = Date.now() + 15000;
                        } else if (e.data.key == 'ReloadSkipped') {
                            // Main thread refused the reload (player healthy) — clear the
                            // early-reload flags so we can re-fire if the player later stalls.
                            // Without this clear, the worker's EarlyReloadTriggered /
                            // EarlyReloadAwaitingResult flags stay set after a healthy-skip,
                            // blocking subsequent early-reload firings in the same break even
                            // if a later poll legitimately calls for one.
                            let cleared = false;
                            for (const channel in StreamInfos) {
                                const si = StreamInfos[channel];
                                if (si && si.EarlyReloadTriggered) {
                                    si.EarlyReloadTriggered = false;
                                    si.EarlyReloadAwaitingResult = false;
                                    si.EarlyReloadCount = Math.max(0, (si.EarlyReloadCount || 0) - 1);
                                    cleared = true;
                                }
                            }
                            if (cleared) {
                                console.log('[AD DEBUG] Reload skipped by main thread (player healthy) — early reload state cleared, can retry');
                            }
                        } else if (e.data.key == 'SimulateAds') {
                            SimulatedAdsDepth = e.data.value;
                            console.log('SimulatedAdsDepth: ' + SimulatedAdsDepth);
                        } else if (e.data.key == 'AllSegmentsAreAdSegments') {
                            AllSegmentsAreAdSegments = !AllSegmentsAreAdSegments;
                            console.log('AllSegmentsAreAdSegments: ' + AllSegmentsAreAdSegments);
                        }
                    });
                    hookWorkerFetch();
                    // Guard the eval — malformed workerString shouldn't silently break
                    // Twitch's player logic without a diagnostic. Worker stays alive on
                    // throw (vaft hooks installed above), but Twitch's logic wouldn't run.
                    try { eval(workerString); } catch (e) { console.error('[AD DEBUG] Worker eval failed — Twitch player logic not loaded:', e); }
                `;
                if (alreadyHooked) {
                    super(twitchBlobUrl, options);
                    console.log('[AD DEBUG] Worker already hooked — reusing without re-injection');
                } else {
                    console.log('[AD DEBUG] Worker intercepted — injecting ad-block hooks');
                    // Revoke previous blob URL to prevent memory accumulation across worker replacements
                    if (injectedBlobUrl && originalRevokeObjectURL) {
                        try { originalRevokeObjectURL.call(URL, injectedBlobUrl); } catch {}
                    }
                    injectedBlobUrl = URL.createObjectURL(new Blob([newBlobStr]));
                    super(injectedBlobUrl, options);
                }
                twitchWorkers.length = 0;
                twitchWorkers.push(this);
                let latestStreamSession = 0;
                this.addEventListener('message', (e) => {
                    if (!isCurrentStreamMessage(this, e.data)) return;
                    if (e.data.sessionId < latestStreamSession) return;
                    if (e.data.sessionId) latestStreamSession = e.data.sessionId;
                    if (e.data.key === 'TASDiagnostic') recordTASDiagnostic(e.data);
                    if (e.data.key == 'UpdateAdBlockBanner') {
                        playerBufferState.lastWorkerPollAt = Date.now();
                        updateAdblockBanner(e.data);
                        // Track backup stream switches (start and end of ad break)
                        if (e.data.hasAds !== !!playerBufferState.inAdBreak) {
                            playerBufferState.lastBackupSwitchAt = Date.now();
                            // Reset position tracking on ad-end so the stream switch gap isn't detected as a jump
                            if (!e.data.hasAds) {
                                playerBufferState.position = 0;
                            }
                        }
                        playerBufferState.inAdBreak = !!e.data.hasAds;
                        if (playerBufferState.inAdBreak) {
                            clearTimeout(doTwitchPlayerTask.pageRefreshTimer);
                            doTwitchPlayerTask.pageRefreshTimer = null;
                        }
                        playerBufferState.activeBackupPlayerType = e.data.hasAds ? (e.data.activeBackupPlayerType || null) : null;
                        // Clear drift catch-up when ads start — don't run 1.1x during ad handling
                        if (e.data.hasAds && (driftCatchUpInterval || driftCatchUpTimeout)) {
                            stopDriftCorrection();
                        }
                    } else if (e.data.key == 'PauseResumePlayer') {
                        doTwitchPlayerTask(true, false);
                    } else if (e.data.key == 'ReloadPlayer') {
                        doTwitchPlayerTask(false, true, e.data.kind);
                    }
                });
                this.addEventListener('message', async event => {
                    if (!twitchWorkers.includes(this)) return;
                    if (event.data.key == 'FetchRequest') {
                        const fetchRequest = event.data.value;
                        const responseData = await handleWorkerFetchRequest(fetchRequest);
                        if (!twitchWorkers.includes(this)) return;
                        this.postMessage({
                            key: 'FetchResponse',
                            value: responseData
                        });
                    }
                });
                // IVS WASM crashes can emit several error events. Deduplicate per worker.
                // Recovery calls the main reload path directly and bypasses the worker's
                // reload cooldown, so allowWorkerCrashReload() bounds it across successive
                // crashed workers: a worker that fails every time would otherwise reload forever.
                let crashed = false;
                this.addEventListener('error', (e) => {
                    if (crashed || !twitchWorkers.includes(this)) return;
                    crashed = true;
                    if (!allowWorkerCrashReload(Date.now())) {
                        console.log('[AD DEBUG] IVS WASM worker crashed again: ' + ((e && e.message) || 'unknown error') + ' — 2 crash reloads in the last 5 minutes, not reloading. Refresh the tab (F5) and report this log');
                        return;
                    }
                    console.log('[AD DEBUG] IVS WASM worker crashed: ' + ((e && e.message) || 'unknown error') + ' — triggering hard reload to recover');
                    try { doTwitchPlayerTask(false, true, 'early'); } catch (err) {
                        console.log('[AD DEBUG] Worker crash recovery failed: ' + err.message);
                    }
                });
            }
        };
        let workerInstance = reinsertWorkers(newWorker, reinsert);
        Object.defineProperty(window, 'Worker', {
            get: function() {
                return workerInstance;
            },
            set: function(value) {
                if (isValidWorker(value)) {
                    workerInstance = value;
                } else {
                    console.log('Attempt to set twitch worker denied');
                }
            }
        });
    }
    // At most two worker-crash reloads per five minutes, counted across workers.
    function allowWorkerCrashReload(now) {
        const times = allowWorkerCrashReload.times || (allowWorkerCrashReload.times = []);
        while (times.length > 0 && now - times[0] > 300000) times.shift();
        if (times.length >= 2) return false;
        times.push(now);
        return true;
    }
    function getPlaybackChannelName(playerAndState) {
        const url = new URL(window.location.href);
        if (url.hostname === 'player.twitch.tv') return url.searchParams.get('channel')?.toLowerCase();
        // The Drops route keeps the live mini-player, so the route is not its channel.
        if (/^\/drops(?:\/|$)/.test(url.pathname)) {
            const current = playerAndState ?? getPlayerAndState();
            if (current?.state?.props?.content?.type !== 'live') return null;
            return current.player?.core?.state?.path?.match(/\/api\/(?:v2\/)?channel\/hls\/([^/?#]+)\.m3u8(?:[?#]|$)/i)?.[1]?.toLowerCase();
        }
        return url.pathname.split('/')[1]?.toLowerCase();
    }
    function isCurrentStreamMessage(worker, message) {
        if (!twitchWorkers.includes(worker)) return false;
        if (!message?.channelName) return true;
        return getPlaybackChannelName() === message.channelName.toLowerCase();
    }
    function getWasmWorkerJs(twitchBlobUrl) {
        if (!getWasmWorkerJs.cache) {
            getWasmWorkerJs.cache = Object.create(null);
        }
        if (getWasmWorkerJs.cache[twitchBlobUrl]) {
            return getWasmWorkerJs.cache[twitchBlobUrl];
        }
        const req = new XMLHttpRequest();
        req.open('GET', twitchBlobUrl, false);
        req.overrideMimeType("text/javascript");
        req.send();
        const text = req.responseText;
        getWasmWorkerJs.cache[twitchBlobUrl] = text;
        return text;
    }
    // Resolve against the fetched playlist, including redirects and inline HLS URIs.
    function resolvePlaylistUrls(textStr, playlistUrl) {
        const resolve = uri => {
            try { return new URL(uri, playlistUrl).href; } catch { return uri; }
        };
        return textStr.split(/\r?\n/).map(line => {
            if (!line.startsWith('#')) return line.trim() ? resolve(line.trim()) : line;
            const prefetch = '#EXT-X-TWITCH-PREFETCH:';
            if (line.startsWith(prefetch)) return prefetch + resolve(line.slice(prefetch.length).trim());
            return line.replace(/([,:])URI="([^"]+)"/g, (_, prefix, uri) => prefix + 'URI="' + resolve(uri) + '"');
        }).join('\n');
    }
    // Hook fetch() in the worker scope to intercept m3u8 playlists and ad segments.
    function hookWorkerFetch() {
        console.log('[AD DEBUG] hookWorkerFetch (vaft)');
        const BLANK_MP4 = new Blob([Uint8Array.from(atob('AAAAKGZ0eXBtcDQyAAAAAWlzb21tcDQyZGFzaGF2YzFpc282aGxzZgAABEltb292AAAAbG12aGQAAAAAAAAAAAAAAAAAAYagAAAAAAABAAABAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADAAABqHRyYWsAAABcdGtoZAAAAAMAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAURtZGlhAAAAIG1kaGQAAAAAAAAAAAAAAAAAALuAAAAAAFXEAAAAAAAtaGRscgAAAAAAAAAAc291bgAAAAAAAAAAAAAAAFNvdW5kSGFuZGxlcgAAAADvbWluZgAAABBzbWhkAAAAAAAAAAAAAAAkZGluZgAAABxkcmVmAAAAAAAAAAEAAAAMdXJsIAAAAAEAAACzc3RibAAAAGdzdHNkAAAAAAAAAAEAAABXbXA0YQAAAAAAAAABAAAAAAAAAAAAAgAQAAAAALuAAAAAAAAzZXNkcwAAAAADgICAIgABAASAgIAUQBUAAAAAAAAAAAAAAAWAgIACEZAGgICAAQIAAAAQc3R0cwAAAAAAAAAAAAAAEHN0c2MAAAAAAAAAAAAAABRzdHN6AAAAAAAAAAAAAAAAAAAAEHN0Y28AAAAAAAAAAAAAAeV0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAACAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAoAAAAFoAAAAAAGBbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAA9CQAAAAABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABLG1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAOxzdGJsAAAAoHN0c2QAAAAAAAAAAQAAAJBhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAoABaABIAAAASAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGP//AAAAOmF2Y0MBTUAe/+EAI2dNQB6WUoFAX/LgLUBAQFAAAD6AAA6mDgAAHoQAA9CW7y4KAQAEaOuPIAAAABBzdHRzAAAAAAAAAAAAAAAQc3RzYwAAAAAAAAAAAAAAFHN0c3oAAAAAAAAAAAAAAAAAAAAQc3RjbwAAAAAAAAAAAAAASG12ZXgAAAAgdHJleAAAAAAAAAABAAAAAQAAAC4AAAAAAoAAAAAAACB0cmV4AAAAAAAAAAIAAAABAACCNQAAAAACQAAA'), c => c.charCodeAt(0))], {type: 'video/mp4'});
        const realFetch = fetch;
        // If playlist rewriting fails, return the untouched response so playback can continue.
        // A failed player request or network error remains a rejection.
        let playlistProcessingFailures = 0;
        const servePlaylistUnmodified = function(err, response, resolve, reject) {
            if (err && err.name === 'AbortError') { reject(err); return; }
            playlistProcessingFailures++;
            if (playlistProcessingFailures === 1 || playlistProcessingFailures % 30 === 0) {
                console.log('[AD DEBUG] Playlist processing failed, served it unmodified so playback continues: ' + (err && err.message ? err.message : err) + ' | ' + playlistProcessingFailures + ' this session');
            }
            resolve(response);
        };
        fetch = async function(url, options) {
            const input = url;
            const requestUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input instanceof Request ? input.url : null;
            if (requestUrl) {
                url = requestUrl.trimEnd();
                let parsedRequestUrl;
                try { parsedRequestUrl = new URL(url); } catch { return realFetch(input, options); }
                const fetchInput = target => input instanceof Request ? new Request(target, input) : target;
                if (BlockClientSideAds && isClientSideAdRequestUrl(parsedRequestUrl)) {
                    // Fail it the way a network filter would, so the player treats it as no ad.
                    self.__tasBlockedCsaiRequests = (self.__tasBlockedCsaiRequests || 0) + 1;
                    if (self.__tasBlockedCsaiRequests === 1 || self.__tasBlockedCsaiRequests % 10 === 0) {
                        console.log('[AD DEBUG] Blocked client-side ad request in player worker (' + parsedRequestUrl.hostname + ') — total: ' + self.__tasBlockedCsaiRequests);
                    }
                    throw new TypeError('Failed to fetch');
                }
                if (AdSegmentCache.has(url)) {
                    return new Response(BLANK_MP4);
                }
                url = url.trimEnd();
                if (!parsedRequestUrl.pathname.includes('/channel/hls/') && (StreamInfosByUrl[url] || parsedRequestUrl.pathname.endsWith('.m3u8'))) {
                    const requestedStream = StreamInfosByUrl[url];
                    const requestId = requestedStream ? ++requestedStream.PlaylistRequestSequence : 0;
                    return new Promise(function(resolve, reject) {
                        const processAfter = async function(response) {
                            if (response.status === 200) {
                                let playlist = await processM3U8(url, resolvePlaylistUrls(await response.text(), response.url || url), realFetch, requestId, requestedStream);
                                if (BlockClientSideAds && !requestedStream?.NativeAdFallback) {
                                    const stripped = stripClientSideAdMarkers(playlist);
                                    if (stripped !== playlist && !self.__tasLoggedMafStrip) {
                                        self.__tasLoggedMafStrip = true;
                                        console.log('[AD DEBUG] Removed twitch-maf-ad marker (client-side ad cue) from playlist — segments unchanged, no backup switch');
                                    }
                                    playlist = stripped;
                                }
                                resolve(new Response(playlist));
                            } else {
                                resolve(response);
                            }
                        };
                        realFetch(fetchInput(url), options).then(function(response) {
                            return processAfter((function() { const copy = response.clone ? response.clone() : response; if (response.url && !copy.url) Object.defineProperty(copy, 'url', {value: response.url}); return copy; })())['catch'](function(err) {
                                servePlaylistUnmodified(err, response, resolve, reject);
                            });
                        })['catch'](function(err) {
                            reject(err);
                        });
                    });
                } else if (url.includes('/channel/hls/') && !url.includes('picture-by-picture')) {
                    V2API = url.includes('/api/v2/');
                    const parsedUrl = new URL(url);
                    const channelName = parsedUrl.pathname.match(/([^\/]+)(?=\.\w+$)/)?.[0];
                    const masterRequestId = ++MasterRequestSequence;
                    if (ActiveStreamInfo?.ChannelName !== channelName) ActiveStreamInfo = null;
                    if (ForceAccessTokenPlayerType) {
                        // parent_domains is used to determine if the player is embeded and stripping it gets rid of fake ads
                        parsedUrl.searchParams.delete('parent_domains');
                        url = parsedUrl.toString();
                    }
                    return new Promise(function(resolve, reject) {
                        const processAfter = async function(response) {
                            if (response.status == 200) {
                                const encodingsM3u8 = resolvePlaylistUrls(await response.text(), response.url || url);
                                const serverTime = getServerTimeFromM3u8(encodingsM3u8);
                                if (masterRequestId !== MasterRequestSequence) { resolve(new Response(encodingsM3u8)); return; }
                                let streamInfo = StreamInfos[channelName];
                                // A reloaded player is normally handed the cached master so it stays on the
                                // session it already had. When reloads on that session keep timing out, the
                                // retry asks for the playlist the new token just fetched instead.
                                let droppedSession = false;
                                if (streamInfo != null && streamInfo.EncodingsM3U8 != null && Date.now() < DiscardStreamSessionUntil) {
                                    DiscardStreamSessionUntil = 0;
                                    droppedSession = true;
                                    console.log('[AD DEBUG] Dropping cached stream session after failed recovery — using the freshly fetched playlist');
                                    streamInfo = null;
                                }
                                if (streamInfo != null && streamInfo.EncodingsM3U8 != null && (streamInfo.ResolutionList.length === 0 || !(await fetchPlaylist(streamInfo.ResolutionList[0].Url, realFetch, BackupRequestTimeout, true)))) {
                                    // The cached encodings are dead (the stream probably restarted)
                                    streamInfo = null;
                                }
                                if (masterRequestId !== MasterRequestSequence) { resolve(new Response(encodingsM3u8)); return; }
                                if (streamInfo == null || streamInfo.EncodingsM3U8 == null) {
                                    // Clear reload-pending flag from a prior stream session — without this,
                                    // a reload triggered on the previous channel bleeds into the new channel's
                                    // cooldown calculation, blocking legitimate end-of-break reloads.
                                    HasTriggeredPlayerReload = false;
                                    console.log('[AD DEBUG] New stream session — channel: ' + channelName + ', API: ' + (V2API ? 'v2' : 'v1'));
                                    StreamInfos[channelName] = streamInfo = createStreamInfo(channelName, encodingsM3u8, parsedUrl.search);
                                    const lines = encodingsM3u8.split(/\r?\n/);
                                    for (let i = 0; i < lines.length - 1; i++) {
                                        if (lines[i].startsWith('#EXT-X-STREAM-INF') && lines[i + 1] && !lines[i + 1].startsWith('#')) {
                                            const attributes = parseAttributes(lines[i]);
                                            const resolution = attributes['RESOLUTION'];
                                            if (resolution) {
                                                const resolutionInfo = {
                                                    Resolution: resolution,
                                                    FrameRate: attributes['FRAME-RATE'],
                                                    // || '' like the three below: CODECS is optional on a STREAM-INF line,
                                                    // and this entry is pushed whenever RESOLUTION is present. Leaving it
                                                    // undefined is what let a direct .startsWith() reader throw and hang the
                                                    // master-playlist fetch. Keep every field in this object string-valued.
                                                    Codecs: attributes['CODECS'] || '',
                                                    // AUDIO/VIDEO/SUBTITLES groups are copied onto the rewritten STREAM-INF
                                                    // line during HEVC→AVC fallback so the variant references matching media
                                                    // groups (mirrors TTV-AB v6.7.5 parser fix). Without these, the rewritten
                                                    // line keeps the original HEVC variant's group ids, which point at audio
                                                    // tracks the AVC backup may not carry — black screen / audio desync.
                                                    Audio: attributes['AUDIO'] || '',
                                                    Video: attributes['VIDEO'] || '',
                                                    Subtitles: attributes['SUBTITLES'] || '',
                                                    Url: lines[i + 1]
                                                };
                                                streamInfo.Urls[lines[i + 1]] = resolutionInfo;
                                                streamInfo.ResolutionList.push(resolutionInfo);
                                            }
                                            StreamInfosByUrl[lines[i + 1]] = streamInfo;
                                        }
                                    }
                                    if (streamInfo.ResolutionList.length === 0) {
                                        console.log('[AD DEBUG] No resolutions parsed from encodings m3u8 — Twitch may have changed the format');
                                    }
                                    // Codec-safe swap-target pool = AVC (H.264) only. Mirrors TTV-AB v12.0.9 /
                                    // parser.ts _isEnhancedCodecString: AV1 ('av0*') is an "enhanced" codec that can go
                                    // BLACK for the whole ad break on some browsers/hardware (GosuDRM/TTV-AB #47), exactly
                                    // like HEVC — so AV1 must NOT be a swap target. If a stream has no AVC at all
                                    // (enhanced-only), this list is empty and the swap below simply doesn't fire — we leave
                                    // the stream untouched, matching TTV-AB's all-enhanced short-circuit.
                                    const decodableResolutionList = streamInfo.ResolutionList.filter((element) => videoCodecFamily(element.Codecs) === 'avc');
                                    // Fire when ANY enhanced variant (HEVC or AV1) is present and we have a decodable (AVC)
                                    // target. Adding av0 here fixes native-AV1 streams that previously never triggered a
                                    // swap and played AV1 straight into the ad-break black screen.
                                    if (AlwaysReloadPlayerOnAd || (decodableResolutionList.length > 0 && streamInfo.ResolutionList.some((element) => { const f = videoCodecFamily(element.Codecs); return f === 'hevc' || f === 'av1'; }) && !SkipPlayerReloadOnHevc)) {
                                        // Replace OR append a STREAM-INF attribute (replace if present, append after a comma if absent).
                                        // Used below to copy AUDIO/VIDEO/SUBTITLES groups from the closest non-HEVC variant onto the
                                        // rewritten HEVC line, matching TTV-AB v6.7.5's parser fix.
                                        const replaceOrAppendStreamInfAttr = (line, key, value) => {
                                            if (typeof value !== 'string' || !value) return line;
                                            const escaped = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
                                            const next = key + '="' + escaped + '"';
                                            const pattern = new RegExp('(^|,)' + key + '=("[^"]*"|[^,]*)');
                                            return pattern.test(line) ? line.replace(pattern, '$1' + next) : line + ',' + next;
                                        };
                                        if (decodableResolutionList.length > 0) {
                                            for (let i = 0; i < lines.length - 1; i++) {
                                                if (lines[i].startsWith('#EXT-X-STREAM-INF')) {
                                                    const resSettings = parseAttributes(lines[i].substring(lines[i].indexOf(':') + 1));
                                                    const codecsKey = 'CODECS';
                                                    const lineFamily = videoCodecFamily(resSettings[codecsKey]);
                                                    if (lineFamily === 'hevc' || lineFamily === 'av1') {
                                                        const oldResolution = resSettings['RESOLUTION'];
                                                        if (!oldResolution) continue;
                                                        const [targetWidth, targetHeight] = oldResolution.split('x').map(Number);
                                                        const targetArea = targetWidth * targetHeight;
                                                        let newResolutionInfo = null;
                                                        let closestDiff = Infinity;
                                                        for (let j = 0; j < decodableResolutionList.length; j++) {
                                                            const candidate = decodableResolutionList[j];
                                                            const [streamWidth, streamHeight] = candidate.Resolution.split('x').map(Number);
                                                            const diff = Math.abs((streamWidth * streamHeight) - targetArea);
                                                            if (diff < closestDiff) {
                                                                closestDiff = diff;
                                                                newResolutionInfo = candidate;
                                                            }
                                                        }
                                                        console.log('ModifiedM3U8 swap ' + resSettings[codecsKey] + ' to ' + newResolutionInfo.Codecs + ' oldRes:' + oldResolution + ' newRes:' + newResolutionInfo.Resolution);
                                                        lines[i] = lines[i].replace(/CODECS="[^"]+"/, `CODECS="${newResolutionInfo.Codecs}"`);
                                                        // Copy media-group attributes from the closest non-HEVC variant so the
                                                        // rewritten line references audio/video/subtitle tracks the AVC backup
                                                        // actually carries. TTV-AB v6.7.5 parser fix.
                                                        lines[i] = replaceOrAppendStreamInfAttr(lines[i], 'AUDIO', newResolutionInfo.Audio);
                                                        lines[i] = replaceOrAppendStreamInfAttr(lines[i], 'VIDEO', newResolutionInfo.Video);
                                                        lines[i] = replaceOrAppendStreamInfAttr(lines[i], 'SUBTITLES', newResolutionInfo.Subtitles);
                                                        lines[i + 1] = newResolutionInfo.Url + ' '.repeat(i + 1);// The stream doesn't load unless each url line is unique
                                                    }
                                                }
                                            }
                                        }
                                        if (decodableResolutionList.length > 0 || AlwaysReloadPlayerOnAd) {
                                            streamInfo.ModifiedM3U8 = lines.join('\n');
                                        }
                                    }
                                }
                                ActiveStreamInfo = streamInfo;
                                streamInfo.LastSeenAt = Date.now();
                                if (droppedSession) {
                                    // The dropped session's break state went with it. Tell the page, or it
                                    // would stay in an ad break if the fresh playlist carries no ads.
                                    postStreamMessage(streamInfo, { key: 'UpdateAdBlockBanner', isMidroll: false, hasAds: false, isStrippingAdSegments: false });
                                }
                                // Note: do NOT set streamInfo.LastPlayerReload here. It was previously
                                // set unconditionally on new stream session creation, which caused the
                                // first end-of-break reload of every new channel to be blocked by
                                // cooldown — the cooldown check treated the session-creation timestamp
                                // as a recent reload, even though no reload had actually occurred.
                                resolve(new Response(replaceServerTimeInM3u8(streamInfo.IsUsingModifiedM3U8 ? streamInfo.ModifiedM3U8 : streamInfo.EncodingsM3U8, serverTime)));
                            } else {
                                resolve(response);
                            }
                        };
                        realFetch(fetchInput(url), options).then(function(response) {
                            return processAfter((function() { const copy = response.clone ? response.clone() : response; if (response.url && !copy.url) Object.defineProperty(copy, 'url', {value: response.url}); return copy; })())['catch'](function(err) {
                                servePlaylistUnmodified(err, response, resolve, reject);
                            });
                        })['catch'](function(err) {
                            reject(err);
                        });
                    });
                }
            }
            return realFetch(input, options);
        };
    }
    async function fetchPlaylist(url, realFetch, timeout = BackupRequestTimeout, media = false) {
        if (!url || timeout <= 0) return null;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeout);
        try {
            const response = await realFetch(url, { signal: controller.signal });
            if (response.status !== 200) return null;
            const text = await response.text();
            if (!text.trimStart().startsWith('#EXTM3U') || (media && !text.includes('#EXTINF:'))) return null;
            return resolvePlaylistUrls(text, response.url || url);
        } catch (error) {
            console.log('[AD DEBUG] Backup playlist fetch failed: ' + error.message);
            return null;
        } finally {
            clearTimeout(timer);
        }
    }
    function getServerTimeFromM3u8(encodingsM3u8) {
        if (V2API) {
            const matches = encodingsM3u8.match(/#EXT-X-SESSION-DATA:DATA-ID="SERVER-TIME",VALUE="([^"]+)"/);
            return matches && matches.length > 1 ? matches[1] : null;
        }
        const matches = encodingsM3u8.match(/SERVER-TIME="([0-9.]+)"/);
        return matches && matches.length > 1 ? matches[1] : null;
    }
    function replaceServerTimeInM3u8(encodingsM3u8, newServerTime) {
        if (V2API) {
            return newServerTime ? encodingsM3u8.replace(/(#EXT-X-SESSION-DATA:DATA-ID="SERVER-TIME",VALUE=")[^"]+(")/, `$1${newServerTime}$2`) : encodingsM3u8;
        }
        return newServerTime ? encodingsM3u8.replace(/(SERVER-TIME=")[0-9.]+"/, `SERVER-TIME="${newServerTime}"`) : encodingsM3u8;
    }
    // Client-side (CSAI) ad requests. The whole host is ad-only, so match by host rather than
    // by path: a path list would silently stop matching when Twitch adds a new ad endpoint.
    // Serialized into the worker — no outer-scope references.
    function isClientSideAdRequestUrl(url) {
        try {
            const parsed = url instanceof URL ? url : new URL(String(url), 'https://www.twitch.tv/');
            return parsed.protocol === 'https:' && (parsed.hostname === 'edge.ads.twitch.tv' || parsed.hostname === 'vaes.amazon-adsystem.com');
        } catch {
            return false;
        }
    }
    // Twitch cues a client-side ad with #EXT-X-DATERANGE:ID="maf-ad-...",CLASS="twitch-maf-ad",...
    // while every segment stays live (GosuDRM/TTV-AB#98: the separate ad video followed the
    // marker 2-8s later in 13 of 15 observed events). Drop just that tag so the player is not
    // cued; the segments are untouched, so this never switches to a backup stream.
    // Serialized into the worker — no outer-scope references.
    function stripClientSideAdMarkers(textStr) {
        if (typeof textStr !== 'string' || textStr.indexOf('twitch-maf-ad') === -1) return textStr;
        return textStr.split('\n').filter(line => !(line.startsWith('#EXT-X-DATERANGE:') && line.includes('CLASS="twitch-maf-ad"'))).join('\n');
    }
    function getDeclaredAdWindow(textStr) {
        let seconds = 0;
        let ads = 0;
        let endMs = 0;
        let podEndMs = 0;
        let podSeconds = 0;
        const starts = [];
        let lastAdStartMs = 0;
        const liveStarts = [];
        if (typeof textStr !== 'string') {
            return { seconds: 0, ads: 0, endMs: 0, starts: [], podEndMs: 0, podSeconds: 0, liveResumeMs: 0 };
        }
        for (const line of textStr.split('\n')) {
            // Twitch marks every content switch with a twitch-stream-source DATERANGE: the ad's
            // own source when it starts, and STREAM-SOURCE="live" at the exact millisecond the
            // last ad ends (equal to START-DATE + DURATION on every committed fixture that runs
            // that far). Collected here and resolved against the ads below.
            if (line.indexOf('CLASS="twitch-stream-source"') !== -1) {
                if (line.indexOf('STREAM-SOURCE="live"') !== -1) {
                    const lm = line.match(/START-DATE="([^"]+)"/);
                    const lms = lm ? Date.parse(lm[1]) : NaN;
                    if (Number.isFinite(lms)) { liveStarts.push(lms); }
                }
                continue;
            }
            if (line.indexOf('CLASS="twitch-stitched-ad"') === -1) { continue; }
            const dm = line.match(/[,:]DURATION=([0-9.]+)/);
            if (!dm) { continue; }
            const dv = parseFloat(dm[1]);
            if (!Number.isFinite(dv) || dv <= 0) { continue; }
            seconds += dv;
            ads++;
            const sm = line.match(/START-DATE="([^"]+)"/);
            if (sm) {
                const startMs = Date.parse(sm[1]);
                if (Number.isFinite(startMs)) {
                    lastAdStartMs = Math.max(lastAdStartMs, startMs);
                    endMs = Math.max(endMs, startMs + dv * 1000);
                    // START-DATE identifies the ad — distinct ads start at distinct times.
                    // The caller unions these across the whole break, because `ads` above
                    // counts one window and a pod is disclosed one ad per poll: a single
                    // window says nothing about how much of the pod was ever marked.
                    starts.push(sm[1]);
                    // Twitch declares the WHOLE pod's length here, and we were never reading
                    // it: `seconds` above sums only the ads currently marked, which is one of
                    // five on a real midroll, so the tail was measured against a fifth of the
                    // pod. Confirmed on both captures (POD-LENGTH 1 / FILLED 30s, POD-LENGTH 5
                    // / FILLED 150s) and against a field log whose 3-ad pod ran 88.0s.
                    //
                    // This is NOT the podLength * 30 that v68.5.33 removed: that 30 was ours,
                    // this is Twitch's own number. Requires POD-POSITION=0, because the pod's
                    // start is that ad's START-DATE and deriving it from a later position would
                    // mean inventing a per-ad length -- exactly what v68.5.33 took out. Only
                    // position 0 has ever been seen marked, so the other case is unmeasured.
                    const pp = line.match(/POD-POSITION="(\d+)"/);
                    const fd = line.match(/POD-FILLED-DURATION="([0-9.]+)"/);
                    if (pp && pp[1] === '0' && fd) {
                        const fdv = parseFloat(fd[1]);
                        if (Number.isFinite(fdv) && fdv > 0 && startMs + fdv * 1000 > podEndMs) {
                            podEndMs = startMs + fdv * 1000;
                            podSeconds = fdv;
                        }
                    }
                }
            }
        }
        // The playlist's return to live: the earliest "live" source that starts after the LAST
        // ad does. Strictly after, so the session's own "live" source from before the break
        // never counts, and a later ad in the same window supersedes an earlier return. This
        // says the playlist is live again, not that the break is over: a pod can continue
        // client-side after its stitched ads.
        let liveResumeMs = 0;
        for (const ls of liveStarts) {
            if (lastAdStartMs > 0 && ls > lastAdStartMs && (liveResumeMs === 0 || ls < liveResumeMs)) {
                liveResumeMs = ls;
            }
        }
        return { seconds: seconds, ads: ads, endMs: endMs, starts: starts,
                 podEndMs: podEndMs, podSeconds: podSeconds, liveResumeMs: liveResumeMs };
    }
    // The playlist's leading edge in the same time base as START-DATE: the last
    // #EXT-X-PROGRAM-DATE-TIME, which advances one segment per poll. Deliberately NOT the
    // `timestamp` DATERANGE's X-SERVER-TIME — that is the pod's creation time and does not move
    // between polls (identical in polls 1 and 6 of the captured fixture), so it cannot serve as a
    // clock. And deliberately not Date.now(): this file already carries getServerTimeFromM3u8
    // because client and server clocks disagree, so a measurement that mixes them is worthless.
    // Serialized into the worker blob — no outer-scope references.
    // Whether the playlist itself proves its stitched ads are over: Twitch's twitch-stream-source
    // "live" DATERANGE starts after the last ad (getDeclaredAdWindow returns 0 for it once a later ad
    // is announced), and at least minTrailingLive live segments follow the held ad block, so a player
    // handed this playlist starts in live content rather than inside the ad. Twitch holds the ad
    // block in the window for ~15 polls after that marker; this is what lets a break end on it.
    function getLiveMarkerAdOver(textStr, minTrailingLive) {
        const liveResumeMs = getDeclaredAdWindow(textStr).liveResumeMs || 0;
        let trailingLive = 0;
        if (liveResumeMs > 0) {
            const lines = textStr.split('\n');
            for (let i = lines.length - 1; i >= 0; i--) {
                if (!lines[i].startsWith('#EXTINF')) continue;
                if (!lines[i].includes(',live')) break;
                trailingLive++;
            }
        }
        return { over: liveResumeMs > 0 && trailingLive >= minTrailingLive, liveResumeMs: liveResumeMs, trailingLive: trailingLive };
    }
    function hasAdTags(textStr) {
        return AdSignifiers.some((s) => s && textStr.includes(s));
    }
    // Spoof ad completion to Twitch's GQL endpoint when an ad break is detected.
    // Twitch's player would normally fire video_ad_impression / video_ad_quartile_complete
    // / video_ad_pod_complete beacons as the ad plays. With ad-blocking, those beacons
    // never fire. Spoofing them mimics the "ad played normally" signal, potentially
    // reducing detection escalation. RADS-token extracted from the stitched-ad DATERANGE
    // line. Failures swallowed — never block normal ad-block flow.
    function notifyAdComplete(textStr, streamInfo) {
        try {
            // Each ad in a pod has its OWN #EXT-X-DATERANGE:ID="stitched-ad-..." line
            // with its own RADS-token, ad-id, creative-id, line-item-id, position, etc.
            // Twitch reveals each ad's DATERANGE only when that ad starts playing, so a
            // 6-ad pod surfaces ONE ad per m3u8 poll across the break. This function is
            // called on every ad-laden poll; streamInfo.SpoofedAdIds dedups across polls
            // so each ad is spoofed exactly once as it appears (full N/N pod coverage).
            const matches = [...textStr.matchAll(/#EXT-X-DATERANGE:(ID="stitched-ad-[^\n]+)\n/g)];
            if (matches.length === 0) {
                if (!notifyAdComplete.loggedNoMatch) {
                    notifyAdComplete.loggedNoMatch = true;
                    const dateRangeLine = textStr.match(/#EXT-X-DATERANGE:[^\n]{0,200}/);
                    console.log('[AD DEBUG] notifyAdComplete: no stitched-ad DATERANGE match. Sample DATERANGE: ' + (dateRangeLine ? dateRangeLine[0] : 'none found'));
                }
                return;
            }
            const spoofedSet = (streamInfo && streamInfo.SpoofedAdIds) || null;
            // True pod size from the m3u8 attribute (present on each DATERANGE); fall
            // back to visible-match count if absent. Keeps total_ads consistent across
            // all ads in the pod even though they surface one poll at a time.
            const podLenMatch = textStr.match(/X-TV-TWITCH-AD-POD-LENGTH="(\d+)"/);
            const podLength = podLenMatch ? parseInt(podLenMatch[1], 10) : matches.length;
            const hasExplicitPodLength = !!podLenMatch;
            // Hot-path early-out: notifyAdComplete now runs every ad-laden poll, and a
            // long multi-ad break has hundreds of polls AFTER the whole pod is already
            // spoofed. Once the dedup set covers the pod, every remaining poll is pure
            // waste — bail before the per-match parseAttributes loop. (size at entry is
            // before this poll's additions, so the poll that completes the pod still
            // runs and attaches pod_complete; only subsequent polls short-circuit.)
            if (hasExplicitPodLength && spoofedSet && spoofedSet.size >= podLength) {
                return;
            }
            let newSpoofed = 0;
            let firstRollType = '';
            let podCompleteSent = false;
            for (let i = 0; i < matches.length; i++) {
                if (hasExplicitPodLength && spoofedSet && spoofedSet.size >= podLength) break;
                // Cheap ID pre-extract for the dedup check — the DATERANGE capture
                // always starts with ID="stitched-ad-<UUID>". Checking the dedup set
                // before the full parseAttributes() avoids re-parsing every already-
                // spoofed ad's attribute string on each poll during the spoofing phase.
                const idMatch = matches[i][1].match(/^ID="([^"]+)"/);
                const stitchedAdId = idMatch ? idMatch[1] : '';
                // Multi-poll dedup: skip ads already spoofed earlier this break.
                if (spoofedSet && stitchedAdId && spoofedSet.has(stitchedAdId)) {
                    continue;
                }
                const attr = parseAttributes(matches[i][1]);
                const radToken = attr['X-TV-TWITCH-AD-RADS-TOKEN'];
                if (!radToken) {
                    if (i === 0 && !notifyAdComplete.loggedNoToken) {
                        notifyAdComplete.loggedNoToken = true;
                        console.log('[AD DEBUG] notifyAdComplete: matched DATERANGE but no RADS token. Attributes: ' + Object.keys(attr).join(', '));
                    }
                    continue;
                }
                const rollType = (attr['X-TV-TWITCH-AD-ROLL-TYPE'] || '').toLowerCase();
                if (!firstRollType) firstRollType = rollType;
                // Prefer m3u8's explicit pod-position when present (e.g. X-TV-TWITCH-AD-POD-POSITION="2");
                // fall back to iteration index for older formats.
                const adPosition = parseInt(attr['X-TV-TWITCH-AD-POD-POSITION'] || String(i), 10);
                // Payload internally consistent with the events we claim happened. Sending
                // quartile_complete{4} + pod_complete = "watched 100% of the ad to completion."
                // Pairing that with mute=true / volume=0 / visible=false / duration=0 is the
                // obvious cross-validation flag if Twitch ever audits. Mirror a normal-viewer
                // state: audio on, visible, full duration. Duration comes from the m3u8
                // attribute when present (fallback 0 keeps the previous behavior if missing).
                const adDuration = parseInt(attr['X-TV-TWITCH-AD-DURATION'] || '0', 10) || 0;
                const payload = {
                    stitched: true,
                    ad_id: stitchedAdId,
                    roll_type: rollType,
                    creative_id: attr['X-TV-TWITCH-AD-CREATIVE-ID'] || '',
                    order_id: attr['X-TV-TWITCH-AD-ORDER-ID'] || '',
                    line_item_id: attr['X-TV-TWITCH-AD-LINE-ITEM-ID'] || '',
                    player_mute: false,
                    player_volume: 1.0,
                    visible: true,
                    duration: adDuration,
                    ad_position: adPosition,
                    total_ads: podLength
                };
                // Batch all 6 events for this ad into one GQL POST. Twitch's endpoint
                // supports JSON-array batched operations natively. Reduces request count
                // 6× and avoids the bot-like fingerprint of firing 6 separate requests
                // in rapid succession.
                const makePacket = (event, extra) => ({
                    operationName: 'ClientSideAdEventHandling_RecordAdEvent',
                    variables: { input: { eventName: event, eventPayload: JSON.stringify({ ...payload, ...extra }), radToken } },
                    extensions: { persistedQuery: { version: 1, sha256Hash: '7e6c69e6eb59f8ccb97ab73686f3d8b7d85a72a0298745ccd8bfc68e4054ca5b' } }
                });
                // Mark this ad spoofed BEFORE building the batch so the pod-complete
                // size check below reflects it.
                if (spoofedSet && stitchedAdId) spoofedSet.add(stitchedAdId);
                const batch = [
                    makePacket('video_ad_impression'),
                    makePacket('video_ad_quartile_complete', { quartile: 1 }),
                    makePacket('video_ad_quartile_complete', { quartile: 2 }),
                    makePacket('video_ad_quartile_complete', { quartile: 3 }),
                    makePacket('video_ad_quartile_complete', { quartile: 4 }),
                ];
                // Complete only a declared pod, after its final ad.
                if (hasExplicitPodLength && (!spoofedSet || spoofedSet.size === podLength)) {
                    batch.push(makePacket('video_ad_pod_complete'));
                    podCompleteSent = true;
                }
                // Surveil GQL response status — distinguishes "spoof fired, accepted" from
                // "spoof fired, Twitch rejected" (400/403/429/5xx). The .catch only fires for
                // network errors / timeouts; non-200 status resolves normally. Without this,
                // detection escalation (Twitch starts rejecting spoof beacons) would be a
                // silent failure mode invisible in field logs. Once-per-session guard prevents
                // spam if rate-limit kicks in across consecutive breaks.
                gqlRequest(batch).then(response => {
                    if (response && response.status !== 200 && !notifyAdComplete.loggedBadStatus) {
                        notifyAdComplete.loggedBadStatus = true;
                        console.log('[AD DEBUG] notifyAdComplete: GQL response status ' + response.status + ' — spoof may be rejected/rate-limited');
                    }
                }).catch(() => {});
                newSpoofed++;
            }
            if (newSpoofed > 0) {
                const total = spoofedSet ? spoofedSet.size : newSpoofed;
                // src= which stream the spoofed DATERANGEs came from (primary vs a
                // committed backup player-type) — surfaces the stream-swap ad-ID
                // mixing limitation: a pod that spoofs across primary+backup shows
                // src changing mid-pod. pod-complete= whether this poll attached the
                // single video_ad_pod_complete (lets you confirm pod completion
                // explicitly instead of inferring it from the total/POD ratio).
                const src = (streamInfo && streamInfo.ActiveBackupPlayerType) || 'primary';
                notifyAdComplete.sessionAdsSpoofed = (notifyAdComplete.sessionAdsSpoofed || 0) + newSpoofed;
                console.log('[AD DEBUG] Spoofed ad completion for ' + newSpoofed + ' new ad(s) (' + total + '/' + podLength + ' pod) ; roll: ' + firstRollType + ', src: ' + src + ', pod-complete: ' + (podCompleteSent ? 'yes' : 'no') + ' [worker: ' + notifyAdComplete.sessionAdsSpoofed + ' ads spoofed]');
            }
        } catch (err) {
            console.log('[AD DEBUG] Ad completion spoof failed: ' + err.message);
        }
    }
    function getMatchedAdSignifiers(textStr) {
        return AdSignifiers.filter((s) => textStr.includes(s));
    }
    // A clean retry must actually contain live media, not just lack a DATERANGE.
    function isCleanAdBackup(playlist) {
        if (hasAdTags(playlist) || /^#EXT-X-(?:ENDLIST|GAP)(?::|\s*$)/m.test(playlist)) return false;
        const lines = playlist.split(/\r?\n/);
        let live = 0;
        for (let i = 0; i < lines.length; i++) {
            if (!lines[i].startsWith('#EXTINF:')) continue;
            const uri = (lines[i + 1] || '').trim();
            if (!/,\s*live\s*$/.test(lines[i]) || !uri || uri.startsWith('#') ||
                AdSegmentCache.has(uri) || AdSegmentURLPatterns.some(p => uri.includes(p))) return false;
            live++;
        }
        return live > 0;
    }
    // Conservative adaptation of upstream early release: remove the held prefix,
    // keep sequence numbers stable, and preserve discontinuity accounting.
    // Complex segment metadata needs its own parser/fixtures; leave it untouched.
    function releaseHeldAdPlaylist(playlist, knownHeldUrls = null) {
        if (/^#EXT-X-(?:KEY|MAP|BYTERANGE|GAP|SKIP|CUE-[^:\r\n]*)(?::|$)/m.test(playlist)) return null;
        if (!knownHeldUrls && /^#EXT-X-(?:PART|PRELOAD-HINT):/m.test(playlist)) return null;
        const lines = playlist.split(/\r?\n/);
        const segments = [];
        for (let i = 0; i < lines.length; i++) {
            if (!lines[i].startsWith('#EXTINF:')) continue;
            const uri = (lines[i + 1] || '').trim();
            if (!uri || uri.startsWith('#')) return null;
            let start = i;
            while (start > 0 && /^#EXT-X-(?:PROGRAM-DATE-TIME:|DISCONTINUITY$|TWITCH-LIVE-SEQUENCE:|DATERANGE:|PART:)/.test(lines[start - 1])) start--;
            segments.push({ start, uri, live: /,\s*live\s*$/.test(lines[i]) && !AdSegmentURLPatterns.some(p => uri.includes(p)) });
        }
        let dropped = segments.length;
        while (dropped > 0 && segments[dropped - 1].live) dropped--;
        if (dropped === 0 || segments.length - dropped < 2) return null;
        const heldUrls = segments.slice(0, dropped).filter(seg => !seg.live).map(seg => seg.uri);
        if (knownHeldUrls && heldUrls.some(uri => !knownHeldUrls.has(uri))) return null;
        const seq = playlist.match(/^#EXT-X-MEDIA-SEQUENCE:(\d+)\s*$/m);
        if (!seq || !Number.isSafeInteger(Number(seq[1]) + dropped)) return null;
        const first = segments[0].start;
        const keep = segments[dropped].start;
        const skippedDiscontinuities = lines.slice(first, keep).filter(line => line === '#EXT-X-DISCONTINUITY').length;
        const isAdMetadata = line => /^#EXT-X-DATERANGE:/.test(line) && (
            /CLASS="twitch-(?:stitched-ad|ad-quartile|maf-ad)"/.test(line) ||
            (line.includes('CLASS="twitch-stream-source"') && !line.includes('STREAM-SOURCE="live"')));
        const header = lines.slice(0, first).filter(line => !isAdMetadata(line) && !line.startsWith('#EXT-X-START:'));
        const index = header.findIndex(line => line.startsWith('#EXT-X-MEDIA-SEQUENCE:'));
        if (index === -1) return null;
        header[index] = '#EXT-X-MEDIA-SEQUENCE:' + (Number(seq[1]) + dropped);
        if (skippedDiscontinuities) {
            const di = header.findIndex(line => line.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE:'));
            const previous = di === -1 ? 0 : Number(header[di].split(':')[1]);
            if (!Number.isSafeInteger(previous + skippedDiscontinuities)) return null;
            const tag = '#EXT-X-DISCONTINUITY-SEQUENCE:' + (previous + skippedDiscontinuities);
            if (di === -1) header.push(tag); else header[di] = tag;
        }
        // Retain the server's live marker even if it occurred in the removed prefix.
        for (const line of lines.slice(first, keep)) {
            if (line.startsWith('#EXT-X-DATERANGE:') && !isAdMetadata(line) && !header.includes(line)) header.push(line);
        }
        const tail = lines.slice(keep).filter(line => !isAdMetadata(line) && !line.startsWith('#EXT-X-TWITCH-PREFETCH:'));
        const output = [...header, ...tail].filter(line => !line.startsWith('#EXT-X-TWITCH-PREFETCH:'));
        if (hasAdTags(output.join('\n'))) return null;
        // A date range needs a program-date anchor on a retained segment.
        const hasProgramTime = output.some(line => line.startsWith('#EXT-X-PROGRAM-DATE-TIME:'));
        const text = (hasProgramTime ? output : output.filter(line => !line.startsWith('#EXT-X-DATERANGE:'))).join('\n');
        return { text, heldUrls };
    }
    function serveNativeAd(streamInfo, playlist) {
        // The worker can already have marked these URLs during an earlier poll.
        // Allow the actual media through along with the original playlist.
        for (const rawLine of playlist.split(/\r?\n/)) {
            const line = rawLine.trim();
            if (!line) continue;
            if (!line.startsWith('#')) {
                AdSegmentCache.delete(line);
            } else {
                const uri = line.match(UriAttributeRegex)?.[1];
                if (uri) AdSegmentCache.delete(uri);
                if (line.startsWith('#EXT-X-TWITCH-PREFETCH:')) {
                    AdSegmentCache.delete(line.slice('#EXT-X-TWITCH-PREFETCH:'.length).trim());
                }
            }
        }
        if (!streamInfo.NativeAdFallback) {
            console.log('[AD DEBUG] No playable media remains after stripping — continuing on the native stream for this break');
            streamInfo.NativeAdFallback = true;
            streamInfo.NativeAdUsedThisBreak = true;
            streamInfo.NativeAdRetryAt = Date.now() + 12000;
            streamInfo.NativeAdRetryIndex = PreferLowQualityBackup ? -1 : 0;
            streamInfo.ActiveBackupPlayerType = null;
            streamInfo.IsStrippingAdSegments = false;
            streamInfo.ConsecutiveAllStrippedPolls = 0;
            streamInfo.EarlyReloadTriggered = false;
            streamInfo.EarlyReloadAwaitingResult = false;
            postStreamMessage(streamInfo, {
                key: 'UpdateAdBlockBanner',
                isMidroll: streamInfo.IsMidroll,
                hasAds: true,
                isStrippingAdSegments: false,
                numStrippedAdSegments: streamInfo.NumStrippedAdSegments,
                activeBackupPlayerType: null
            });
        }
        return playlist;
    }
    // Remove ad segments from an m3u8 playlist and cache their URLs for replacement
    function stripAdSegments(textStr, stripAllSegments, streamInfo, nativeAdPlaylist) {
        const adUrls = new Set();
        const previouslyStripped = streamInfo.NumStrippedAdSegments;
        let hasStrippedAdSegments = false;
        let inCueOut = false;
        const liveSegments = [];
        let segmentNumber = -1;
        const lines = textStr.split(/\r?\n/);
        const newAdUrl = 'https://twitch.tv';
        // Log ad tracking attribute names once per stream (helps identify new beacons)
        if (!streamInfo.HasLoggedAdAttributes) {
            const adAttrs = textStr.match(/X-TV-TWITCH-AD[A-Z-]*(?==")/g);
            if (adAttrs && adAttrs.length > 0) {
                streamInfo.HasLoggedAdAttributes = true;
                console.log('[AD DEBUG] Ad tracking attributes seen: ' + [...new Set(adAttrs)].join(', '));
            }
        }
        // Log potential ad markers that aren't in AdSignifiers (candidates for future inclusion)
        if (!streamInfo.HasLoggedUnknownSignifiers) {
            const candidates = new Set();
            let sm;
            const classRe = /EXT-X-DATERANGE:[^\n]*CLASS="(twitch-[^"]+)"/g;
            while ((sm = classRe.exec(textStr)) !== null) {
                candidates.add('EXT-X-DATERANGE:CLASS="' + sm[1] + '"');
            }
            const tagRe = /(SCTE35-[A-Z-]+|EXT-X-CUE-[A-Z-]+)/g;
            while ((sm = tagRe.exec(textStr)) !== null) {
                candidates.add(sm[1]);
            }
            // Substring check (not exact): a candidate is "known" if any AdSignifier
            // appears within it. This handles prefix signifiers like 'twitch-stitched'
            // covering 'EXT-X-DATERANGE:CLASS="twitch-stitched-ad"' etc.
            const unknown = [...candidates].filter(c =>
                !AdSignifiers.some(s => s && c.includes(s)) &&
                !KnownNonAdSignifiers.some(s => s && c.includes(s))
            );
            if (unknown.length > 0) {
                streamInfo.HasLoggedUnknownSignifiers = true;
                console.log('[AD DEBUG] Potential ad markers seen but not in AdSignifiers: ' + unknown.join(', ') + ' (candidates for future inclusion)');
            }
        }
        for (let i = 0; i < lines.length; i++) {
            let line = lines[i];
            if (line.startsWith('#EXTINF')) segmentNumber++;
            // Track SCTE-35 CUE-OUT/CUE-IN ad boundaries
            if (line.includes('EXT-X-CUE-OUT')) {
                if (!inCueOut) {
                    console.log('[AD DEBUG] SCTE-35 CUE-OUT — ad boundary entered');
                }
                inCueOut = true;
            } else if (line.includes('EXT-X-CUE-IN')) {
                if (inCueOut) {
                    console.log('[AD DEBUG] SCTE-35 CUE-IN — ad boundary exited');
                }
                inCueOut = false;
            }
            // Remove tracking urls which appear in the overlay UI
            lines[i] = line.replaceAll(TwitchAdUrlRewriteRegex, `$1${newAdUrl}$2`);
            const isLiveSegment = line.includes(',live');
            if (i < lines.length - 1 && line.startsWith('#EXTINF') && (!isLiveSegment || stripAllSegments || AllSegmentsAreAdSegments || inCueOut)) {
                const segmentUrl = lines[i + 1];
                if (!AdSegmentCache.has(segmentUrl) && !adUrls.has(segmentUrl)) {
                    streamInfo.NumStrippedAdSegments++;
                }
                adUrls.add(segmentUrl);
                hasStrippedAdSegments = true;
            } else if (i < lines.length - 1 && line.startsWith('#EXTINF') && AdSegmentURLPatterns.some((p) => lines[i + 1].includes(p))) {
                console.log('[AD DEBUG] Ad segment detected via URL pattern: ' + lines[i + 1]);
                adUrls.add(lines[i + 1]);
                hasStrippedAdSegments = true;
                streamInfo.NumStrippedAdSegments++;
            } else if (i < lines.length - 1 && line.startsWith('#EXTINF') && isLiveSegment) {
                liveSegments.push({ extinf: line, url: lines[i + 1], number: segmentNumber, index: i });
            } else if (line.startsWith('#EXT-X-PART:')) {
                // LL-HLS part: URI is inline as an attribute. Strip if it matches a known
                // ad URL (already in cache from a parallel EXTINF strip, or matches a URL pattern).
                // Without this, the player may use the parts path to fetch ad media via low-latency.
                const partUriMatch = line.match(UriAttributeRegex);
                const partUri = partUriMatch ? partUriMatch[1] : '';
                if (partUri && (adUrls.has(partUri) || AdSegmentCache.has(partUri) || AdSegmentURLPatterns.some((p) => partUri.includes(p)))) {
                    adUrls.add(partUri);
                    lines[i] = '';
                    hasStrippedAdSegments = true;
                }
            } else if (line.startsWith('#EXT-X-TWITCH-PREFETCH:') || line.startsWith('#EXT-X-PRELOAD-HINT:')) {
                // LL-HLS prefetch/preload hints can point at upcoming ad segments before any
                // EXTINF line or ad signifier has materialized in the playlist. If we only
                // strip prefetch hints AFTER hasStrippedAdSegments is set, the first poll of
                // an ad break can leak a prefetch hint pointing at an ad URL — the player
                // then pre-fetches ad media via the LL-HLS path before our usual strip catches
                // up, producing an ad flash. Detect the ad URL here so hasStrippedAdSegments
                // flips on the first poll and the post-loop unconditional prefetch strip fires.
                // Ported from TTV-AB 52b41b4.
                // Format: '#EXT-X-TWITCH-PREFETCH:https://url/here.ts' (raw URL after the colon)
                //     or: '#EXT-X-PRELOAD-HINT:TYPE=PART,URI="url"' (URI attribute)
                let hintUrl = '';
                if (line.startsWith('#EXT-X-TWITCH-PREFETCH:')) {
                    hintUrl = line.substring('#EXT-X-TWITCH-PREFETCH:'.length).trim();
                } else {
                    const hintMatch = line.match(/URI="([^"]+)"/);
                    hintUrl = hintMatch ? hintMatch[1] : '';
                }
                if (hintUrl && (adUrls.has(hintUrl) || AdSegmentCache.has(hintUrl) || AdSegmentURLPatterns.some((p) => hintUrl.includes(p)))) {
                    adUrls.add(hintUrl);
                    hasStrippedAdSegments = true;
                }
            }
        }
        // Moved out of the per-line loop: a per-line scan for any signifier is
        // semantically equivalent to a single full-text scan, since the check has
        // no line-level state — it just flips hasStrippedAdSegments = true on first
        // match. One scan instead of N_lines * N_signifiers scans (~100x fewer
        // includes() calls on a typical 100-line m3u8).
        if (!hasStrippedAdSegments && hasAdTags(textStr)) {
            hasStrippedAdSegments = true;
        }
        if (hasStrippedAdSegments) {
            for (let i = 0; i < lines.length; i++) {
                // No low latency during ads (otherwise it's possible for the player to prefetch and display ad segments)
                if (lines[i].startsWith('#EXT-X-TWITCH-PREFETCH:') || lines[i].startsWith('#EXT-X-PRELOAD-HINT:')) {
                    lines[i] = '';
                }
            }
        } else {
            streamInfo.NumStrippedAdSegments = 0;
        }
        // Keep a contiguous run: removed ads still occupy sequence numbers in the source.
        if (liveSegments.length > 0) {
            let first = liveSegments.length - 1;
            while (first > 0 && liveSegments[first].number === liveSegments[first - 1].number + 1) first--;
            // Repeated polls of the same live tail do not replenish the playback budget.
            if (streamInfo.RecoverySegments?.at(-1)?.url !== liveSegments.at(-1).url) {
                streamInfo.RecoverySegmentsAt = Date.now();
            }
            streamInfo.RecoverySegments = liveSegments.slice(Math.max(first, liveSegments.length - 6));
            const start = streamInfo.RecoverySegments[0];
            const end = streamInfo.RecoverySegments[streamInfo.RecoverySegments.length - 1];
            const seq = Number((textStr.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/) || [])[1] || 0);
            streamInfo.RecoveryStartSeq = seq + start.number;
            // Cache the original metadata too. A later ad playlist can use different
            // encryption keys, init maps and discontinuity counters than this content.
            let bodyStart = start.index;
            while (bodyStart > 0 && (lines[bodyStart - 1].startsWith('#') || !lines[bodyStart - 1].trim())) bodyStart--;
            const before = lines.slice(0, bodyStart);
            const headers = lines.filter(line => /^#EXTM3U$|^#EXT-X-(?:VERSION|TARGETDURATION|INDEPENDENT-SEGMENTS)(?::|$)/.test(line));
            const discontinuitySeq = Number((textStr.match(/#EXT-X-DISCONTINUITY-SEQUENCE:(\d+)/) || [])[1] || 0)
                + before.filter(line => line === '#EXT-X-DISCONTINUITY').length;
            headers.push('#EXT-X-MEDIA-SEQUENCE:' + streamInfo.RecoveryStartSeq, '#EXT-X-DISCONTINUITY-SEQUENCE:' + discontinuitySeq);
            for (const tag of ['#EXT-X-KEY:', '#EXT-X-MAP:']) {
                const active = lines.slice(0, start.index).filter(line => line.startsWith(tag)).pop();
                if (active) headers.push(active);
            }
            const body = lines.slice(bodyStart, end.index + 2).filter(line =>
                (line.trim() && !line.startsWith('#')) || /^#EXTINF:|^#EXT-X-(?:KEY|MAP|PROGRAM-DATE-TIME|BYTERANGE|DISCONTINUITY|GAP)(?::|$)/.test(line));
            streamInfo.RecoveryM3U8 = [...headers, ...body].join('\n');
        }
        // If all segments were stripped, try to prevent black screen via recovery content.
        // Prefer the full-playlist snapshot from a recent non-ad poll (mirrors TTV-AB
        // LastCleanNativeM3U8 approach) — gives the player 4-6 live segments worth of
        // content vs the thin per-segment recovery cache. Falls back to the per-segment
        // cache if the snapshot is stale or missing.
        if (hasStrippedAdSegments && liveSegments.length === 0) {
            // Cached media URLs may no longer load after a long break or pause.
            if (streamInfo.RecoverySegments?.length &&
                (!streamInfo.RecoverySegmentsAt || Date.now() - streamInfo.RecoverySegmentsAt > 30000)) {
                streamInfo.RecoverySegments = [];
                streamInfo.RecoverySegmentsAt = 0;
                streamInfo.RecoveryM3U8 = null;
                streamInfo.RecoveryStartSeq = undefined;
            }
            streamInfo.ConsecutiveAllStrippedPolls = (streamInfo.ConsecutiveAllStrippedPolls || 0) + 1;
            streamInfo.TotalAllStrippedPolls = (streamInfo.TotalAllStrippedPolls || 0) + 1;
            if (!streamInfo.FreezeStartedAt) streamInfo.FreezeStartedAt = Date.now();
            // Primary: fresh full-playlist snapshot (< 1.5s old, must not itself contain ad markers)
            const snapshotAge = streamInfo.LastCleanNativePlaylistAt ? (Date.now() - streamInfo.LastCleanNativePlaylistAt) : Infinity;
            // Post-ad re-entry guard (mirrors TTV-AB v9.1.3): on a consecutive break that re-enters
            // within the 8s post-ad reload window, the snapshot can straddle the end-of-break reload
            // boundary and replay stale content from the previous cycle. Skip it and fall through to
            // the per-segment recovery cache, which is rebuilt from the current break's polls.
            const recentReloadReentry = streamInfo.LastPlayerReload && (Date.now() - streamInfo.LastPlayerReload) < 8000;
            if (streamInfo.LastCleanNativeM3U8 && snapshotAge <= 1500 && !recentReloadReentry && !hasAdTags(streamInfo.LastCleanNativeM3U8)) {
                console.log('[AD DEBUG] All segments stripped — reusing last clean native playlist (' + snapshotAge + 'ms old)');
                for (const url of adUrls) AdSegmentCache.set(url, Date.now());
                streamInfo.IsStrippingAdSegments = hasStrippedAdSegments;
                return streamInfo.LastCleanNativeM3U8;
            }
            const nativePlayable = nativeAdPlaylist && (/^#EXTINF:[^\n]*\n(?:#(?!EXT-X-GAP\b)[^\n]*\n)*[^#\s]/m.test(nativeAdPlaylist)
                || /^#EXT-X-PART:(?![^\n]*\bGAP=YES\b).*URI="[^"]+"/m.test(nativeAdPlaylist));
            const recoverySegments = streamInfo.RecoverySegments || [];
            const recoveryDurationMs = recoverySegments.reduce((duration, segment) =>
                duration + (Number.parseFloat(segment.extinf.slice('#EXTINF:'.length)) || 0) * 1000, 0);
            // Reuse cached media only while it could still bridge the break. If native
            // playback is unavailable, keep offering the cache until its existing expiry.
            if (recoverySegments.length > 0 && (!nativePlayable || Date.now() - streamInfo.RecoverySegmentsAt < recoveryDurationMs)) {
                console.log('[AD DEBUG] All segments stripped — restoring ' + streamInfo.RecoverySegments.length + ' recovery segments');
                // Replace the ad media section instead of appending cached content after it.
                // Otherwise each retained ad entry shifts the cached segment's sequence number.
                const recovery = streamInfo.RecoveryM3U8 || [
                    ...lines.filter(line => /^#EXTM3U$|^#EXT-X-(?:VERSION|TARGETDURATION)(?::|$)/.test(line)),
                    '#EXT-X-MEDIA-SEQUENCE:' + (streamInfo.RecoveryStartSeq || 0),
                    ...streamInfo.RecoverySegments.flatMap(segment => [segment.extinf, segment.url])
                ].join('\n');
                lines.splice(0, lines.length, ...recovery.split('\n'));
            } else if (nativePlayable) {
                streamInfo.NumStrippedAdSegments = previouslyStripped;
                return serveNativeAd(streamInfo, nativeAdPlaylist);
            }
        } else if (liveSegments.length > 0) {
            // Reset freeze counter when live segments are available
            streamInfo.ConsecutiveAllStrippedPolls = 0;
        }
        streamInfo.IsStrippingAdSegments = hasStrippedAdSegments;
        const now = Date.now();
        for (const url of adUrls) AdSegmentCache.set(url, now);
        // Throttle cache prune to once per 60s. The 120s TTL gives plenty of headroom
        // and scanning the full cache on every m3u8 poll adds up during heavy ad break
        // sequences (LL-HLS can poll multiple times per second). Ported from TTV-AB.
        if (!streamInfo.LastAdCachePruneAt || now - streamInfo.LastAdCachePruneAt > 60000) {
            streamInfo.LastAdCachePruneAt = now;
            AdSegmentCache.forEach((value, key, map) => {
                if (value < now - 120000) {
                    map.delete(key);
                }
            });
            // Bound the cache to prevent unbounded growth on long sessions. Each entry is
            // a URL string + Date.now() timestamp (~200-300 bytes); over a multi-hour session
            // with frequent ad breaks, the Map can reach MB-scale. When size > 1000, evict
            // the oldest 200 entries (Map iteration order is insertion order, so FIFO).
            // Old ad URLs are unlikely to be requested again; if they are, they'll be
            // re-cached via the strip path normally.
            if (AdSegmentCache.size > 1000) {
                let evicted = 0;
                for (const url of AdSegmentCache.keys()) {
                    AdSegmentCache.delete(url);
                    if (++evicted >= 200) break;
                }
                if (!streamInfo.LoggedAdCacheSize1k) {
                    streamInfo.LoggedAdCacheSize1k = true;
                    console.log('[AD DEBUG] AdSegmentCache exceeded 1000 entries — evicted oldest ' + evicted + ' (now ' + AdSegmentCache.size + ')');
                }
            }
        }
        return lines.join('\n');
    }
    // Find the closest matching stream URL for a given resolution from a master m3u8
    // Video codec family from an m3u8 CODECS attribute. Returns 'unknown' for a missing or
    // unrecognised attribute rather than throwing — a variant without CODECS used to blow up
    // the raw .startsWith() checks below and hang the master-playlist fetch. Ported from
    // testing v674. Serialized into the worker blob — must not reference outer-scope variables.
    function videoCodecFamily(codecs) {
        if (!codecs) return 'unknown';
        // Scan every comma-separated entry rather than assuming the video codec is listed
        // first — an audio-first CODECS value would otherwise silently classify 'unknown'.
        const parts = String(codecs).toLowerCase().split(',');
        for (let i = 0; i < parts.length; i++) {
            const c = parts[i].trim();
            if (c.startsWith('avc')) return 'avc';
            if (c.startsWith('hev') || c.startsWith('hvc')) return 'hevc';
            if (c.startsWith('av0')) return 'av1';
        }
        return 'unknown';
    }
    function getStreamUrlForResolution(encodingsM3u8, resolutionInfo, streamInfo) {
        const encodingsLines = encodingsM3u8.split(/\r?\n/);
        const [targetWidth, targetHeight] = resolutionInfo.Resolution.split('x').map(Number);
        const targetFamily = videoCodecFamily(resolutionInfo.Codecs);
        let matchedResolutionUrl = null;
        let matchedFrameRate = false;
        let closestResolutionUrl = null;
        let closestResolutionDifference = Infinity;
        let unknownClosestUrl = null;
        let unknownClosestDifference = Infinity;
        let fallbackClosestUrl = null;
        let fallbackClosestDifference = Infinity;
        for (let i = 0; i < encodingsLines.length - 1; i++) {
            const nextLine = encodingsLines[i + 1]?.trim();
            if (encodingsLines[i].startsWith('#EXT-X-STREAM-INF') && nextLine && !nextLine.startsWith('#') && (nextLine.includes('.m3u8') || nextLine.includes('://'))) {
                const attributes = parseAttributes(encodingsLines[i]);
                const resolution = attributes['RESOLUTION'];
                const frameRate = attributes['FRAME-RATE'];
                const family = videoCodecFamily(attributes['CODECS']);
                const knownSameFamily = targetFamily === 'unknown' || (family === targetFamily && family !== 'unknown');
                const unknownFamily = family === 'unknown';
                if (resolution) {
                    const [width, height] = resolution.split('x').map(Number);
                    const difference = Math.abs((width * height) - (targetWidth * targetHeight));
                    if (knownSameFamily) {
                        if (resolution == resolutionInfo.Resolution && (!matchedResolutionUrl || (!matchedFrameRate && frameRate == resolutionInfo.FrameRate))) {
                            matchedResolutionUrl = encodingsLines[i + 1];
                            matchedFrameRate = frameRate == resolutionInfo.FrameRate;
                            if (matchedFrameRate) {
                                return matchedResolutionUrl;
                            }
                        }
                        if (difference < closestResolutionDifference) {
                            closestResolutionUrl = encodingsLines[i + 1];
                            closestResolutionDifference = difference;
                        }
                    } else if (unknownFamily) {
                        if (difference < unknownClosestDifference) {
                            unknownClosestUrl = encodingsLines[i + 1];
                            unknownClosestDifference = difference;
                        }
                    } else if (difference < fallbackClosestDifference) {
                        fallbackClosestUrl = encodingsLines[i + 1];
                        fallbackClosestDifference = difference;
                    }
                }
            }
        }
        const sameFamilyPick = matchedResolutionUrl || closestResolutionUrl;
        if (sameFamilyPick) {
            return sameFamilyPick;
        }
        if (unknownClosestUrl) {
            if (streamInfo && !streamInfo.LoggedCodecUnknownThisBreak) {
                streamInfo.LoggedCodecUnknownThisBreak = true;
                console.log('[AD DEBUG] Backup selection codec unverified: no ' + targetFamily + ' variant in backup master for ' + resolutionInfo.Resolution + ' (' + (resolutionInfo.Codecs || 'no CODECS') + ') — using a variant with no recognisable video codec (codec unconfirmed on splice)');
            }
            return unknownClosestUrl;
        }
        if (fallbackClosestUrl && streamInfo && !streamInfo.LoggedCodecMismatchThisBreak) {
            streamInfo.LoggedCodecMismatchThisBreak = true;
            console.log('[AD DEBUG] Backup selection codec mismatch: no ' + targetFamily + ' variant in backup master for ' + resolutionInfo.Resolution + ' (' + (resolutionInfo.Codecs || 'no CODECS') + ') — falling back cross-family (error-4000 risk on splice)');
        }
        return fallbackClosestUrl;
    }
    // Core ad-blocking logic: detect ads in m3u8, fetch backup streams, strip ad segments
    function processM3U8(url, textStr, realFetch, requestId = 0, requestedStream = StreamInfosByUrl[url]) {
        const streamInfo = requestedStream;
        if (!streamInfo) return Promise.resolve(textStr);
        const process = async () => {
            if (StreamInfos[streamInfo.ChannelName] !== streamInfo || ActiveStreamInfo !== streamInfo) {
                return stripAdSegments(textStr, false, streamInfo);
            }
            if (requestId && requestId < (streamInfo.LastPlaylistRequest.get(url) || 0)) {
                return streamInfo.LastProcessedPlaylist.get(url);
            }
            const result = await processStreamPlaylist(url, textStr, realFetch, streamInfo);
            streamInfo.LastPlaylistRequest.set(url, requestId);
            streamInfo.LastProcessedPlaylist.set(url, result);
            return result;
        };
        // A failed poll must reject its caller without preventing later polls from running.
        const task = streamInfo.ProcessingQueue.then(process, process);
        streamInfo.ProcessingQueue = task;
        return task;
    }
    function postStreamMessage(streamInfo, message) {
        if (StreamInfos[streamInfo.ChannelName] === streamInfo && ActiveStreamInfo === streamInfo) {
            postMessage({ ...message, channelName: streamInfo.ChannelName, sessionId: streamInfo.SessionId });
        }
    }
    function resetAdEndTracking(streamInfo) {
        streamInfo.PendingAdEndAt = 0;
        streamInfo.LastCandidateCleanAt = 0;
        streamInfo.LastCleanSequence = null;
        streamInfo.LastCleanSignature = null;
        streamInfo.HasAdvancedCleanPlaylist = false;
        streamInfo.AdEndBounceCount = 0;
    }
    function triggerEarlyReloadIfNeeded(streamInfo, sticky = false) {
        const recoveryThin = (streamInfo.RecoverySegments?.length || 0) < 3;
        const maxEarlyReloads = recoveryThin ? Math.max(2, streamInfo.PodLength || 1) : Math.max(1, streamInfo.PodLength || 1);
        const effectiveThreshold = recoveryThin ? 1 : EarlyReloadPollThreshold;
        if (EarlyReloadPollThreshold > 0 && (streamInfo.ConsecutiveAllStrippedPolls || 0) >= effectiveThreshold && !streamInfo.EarlyReloadTriggered && (streamInfo.EarlyReloadCount || 0) < maxEarlyReloads) {
            streamInfo.EarlyReloadTriggered = true;
            streamInfo.EarlyReloadAwaitingResult = true;
            streamInfo.EarlyReloadCount = (streamInfo.EarlyReloadCount || 0) + 1;
            streamInfo.EarlyReloadAtPoll = streamInfo.TotalAllStrippedPolls || streamInfo.ConsecutiveAllStrippedPolls;
            const reason = recoveryThin ? ' (thin recovery cache: ' + (streamInfo.RecoverySegments?.length || 0) + ' segments)' : '';
            console.log('[AD DEBUG] Early reload triggered' + (sticky ? ' (sticky path)' : '') + ': ' + streamInfo.ConsecutiveAllStrippedPolls + ' consecutive all-stripped polls' + reason + ' [' + streamInfo.EarlyReloadCount + '/' + maxEarlyReloads + ']');
            postStreamMessage(streamInfo, { key: 'ReloadPlayer', kind: 'early' });
        }
    }
    async function processStreamPlaylist(url, textStr, realFetch, streamInfo) {
        if (!streamInfo) {
            return textStr;
        }
        streamInfo.LastSeenAt = Date.now();
        if (HasTriggeredPlayerReload) {
            HasTriggeredPlayerReload = false;
            streamInfo.LastPlayerReload = Date.now();
        }
        // Detection diagnostic: if Twitch shuts a stream down (anti-ad-block detection
        // response observed in field reports), the m3u8 transitions to a stream-end shape
        // — `EXT-X-ENDLIST` present and no `#EXTINF:` segment lines. Log once per stream
        // session so users / bug reporters can include the transition timestamp in repros.
        if (!streamInfo.LoggedOfflineTransition && textStr.includes('#EXT-X-ENDLIST') && !textStr.includes('#EXTINF:')) {
            streamInfo.LoggedOfflineTransition = true;
            console.log('[AD DEBUG] Stream ended / offline shape detected — m3u8 has #EXT-X-ENDLIST with no segments. Possible Twitch detection response, broadcaster ended stream, or natural end-of-broadcast');
        }
        if (!streamInfo.HasCheckedUnknownTags) {
            streamInfo.HasCheckedUnknownTags = true;
            const unknownAdTags = textStr.match(/#EXT[^:\n]*(?:ad|cue|scte|sponsor)[^:\n]*/gi);
            if (unknownAdTags) {
                const unknown = unknownAdTags.filter(t => !AdSignifiers.some(s => s && t.includes(s)));
                if (unknown.length > 0) {
                    console.log('[AD DEBUG] Unknown ad-related tags found: ' + [...new Set(unknown)].join(', '));
                }
            }
        }
        const rawAdTags = hasAdTags(textStr) || SimulatedAdsDepth > 0;
        let haveAdTags = rawAdTags;
        // Only accelerate a confirmed return to live. Once released, keep the held
        // prefix out of later markerless polls so MEDIA-SEQUENCE cannot go backward.
        if (LiveMarkerBreakEnd && SimulatedAdsDepth === 0) {
            const confirmed = rawAdTags && getLiveMarkerAdOver(textStr, 2).over;
            const heldByPlaylist = streamInfo.EarlyReleaseHeldUrlsByPlaylist;
            const knownHeldUrls = heldByPlaylist.get(url);
            const carry = !rawAdTags && knownHeldUrls;
            const released = confirmed || carry ? releaseHeldAdPlaylist(textStr, carry || null) : null;
            if (released) {
                heldByPlaylist.set(url, new Set(released.heldUrls));
                for (const uri of released.heldUrls) {
                    AdSegmentCache.set(uri, Date.now());
                }
                textStr = released.text;
                haveAdTags = false;
            } else if (knownHeldUrls && (!carry || !textStr.split(/\r?\n/).some(line => knownHeldUrls.has(line.trim())))) {
                heldByPlaylist.delete(url);
            }
        }
        if (haveAdTags && !streamInfo.NativeAdFallback && LiveMarkerBreakEnd && SimulatedAdsDepth === 0) {
            const adOver = getLiveMarkerAdOver(textStr, 4);
            if (adOver.over) {
                haveAdTags = false;
                const heldLines = textStr.split('\n');
                for (let hi = 0; hi < heldLines.length - 1; hi++) {
                    if (heldLines[hi].startsWith('#EXTINF') && !heldLines[hi].includes(',live')) {
                        AdSegmentCache.set(heldLines[hi + 1].trim(), Date.now());
                    }
                }
                streamInfo.LiveMarkerCleanPolls = (streamInfo.LiveMarkerCleanPolls || 0) + 1;
                if (streamInfo.LiveMarkerCleanPolls === 1) {
                    console.log('[AD DEBUG] Playlist marked live after the last ad, ' + adOver.trailingLive + ' live segments behind the held ad block — counting its leftover ad markers as clean (LiveMarkerBreakEnd)');
                }
            }
        }
        if (!haveAdTags && streamInfo.LiveMarkerCleanPolls > 0 && haveAdTags === rawAdTags) {
            console.log('[AD DEBUG] Leftover ad markers gone after ' + streamInfo.LiveMarkerCleanPolls + ' poll(s) counted as clean by LiveMarkerBreakEnd');
            streamInfo.LiveMarkerCleanPolls = 0;
        } else if (haveAdTags) {
            streamInfo.LiveMarkerCleanPolls = 0;
        }
        // Cache the clean main stream m3u8 for all-stripped recovery fallback.
        // Updated during non-ad polls (outside of any ad break), so by the time an ad
        // break starts, streamInfo.LastCleanNativeM3U8 holds a snapshot ~1-2 seconds old
        // with several live segments. When heavy SSAI breaks leave the main playlist
        // entirely stripped, stripAdSegments replays this snapshot instead of the thin
        // RecoverySegments array — typically gives the player 4-6 live segments of
        // content to chew on vs the 1-2 cached individual segments.
        // Mirrors TTV-AB src/modules/processor.ts:733-736.
        if (!rawAdTags && !streamInfo.IsShowingAd && textStr.indexOf('#EXTINF') !== -1) {
            streamInfo.LastCleanNativeM3U8 = textStr;
            streamInfo.LastCleanNativePlaylistAt = Date.now();
        }
        if (haveAdTags) {
            // Bounce-tolerant reset: keep PendingAdEndAt alive across short flips back to ad-marked
            // so the slow-path max-wait gate can still fire when bouncing markers prevent
            // CleanPlaylistCount from reaching threshold. Mirrors TTV-AB v6.6.7 #1.
            const adEndStalenessMs = 12000;
            if (streamInfo.PendingAdEndAt && (Date.now() - streamInfo.LastCandidateCleanAt) < adEndStalenessMs) {
                streamInfo.AdEndBounceCount = (streamInfo.AdEndBounceCount || 0) + 1;
            } else {
                resetAdEndTracking(streamInfo);
            }
            streamInfo.CleanPlaylistCount = 0;
            streamInfo.IsMidroll = (streamInfo.IsShowingAd && streamInfo.IsMidroll) || /"midroll"/i.test(textStr);
            if (!streamInfo.IsShowingAd) {
                streamInfo.IsShowingAd = true;
                streamInfo.AdBreakStartedAt = Date.now();
                const podLengthMatch = textStr.match(/X-TV-TWITCH-AD-POD-LENGTH="(\d+)"/);
                const podLength = podLengthMatch ? parseInt(podLengthMatch[1], 10) : 1;
                // Reset early-reload state for new ad break; allow up to one early reload per ad in pod
                streamInfo.PodLength = podLength;
                streamInfo.EarlyReloadTriggered = false;
                streamInfo.EarlyReloadCount = 0;
                streamInfo.EarlyReloadAtPoll = 0;
                // Track high-confidence ad markers to distinguish real ads from false-positive signifier matches
                streamInfo.AdSegmentsSeenThisBreak = false;
                streamInfo.HasConfirmedAdAttrs = textStr.includes('X-TV-TWITCH-AD-AD-SESSION-ID') || textStr.includes('X-TV-TWITCH-AD-RADS-TOKEN');
                streamInfo.CycleRescuedThisBreak = false;
                streamInfo.LastCommittedBackupPlayerType = null;
                streamInfo.FreezeStartedAt = 0;
                streamInfo.CsaiOnlyThisBreak = false;// Reset sticky CSAI flag for new break
                console.log('[AD DEBUG] Ad detected — type: ' + (streamInfo.IsMidroll ? 'midroll' : 'preroll') + ', channel: ' + streamInfo.ChannelName + ', pod: ' + podLength + ' ad(s) (~' + (podLength * 30) + 's expected), signifiers: ' + getMatchedAdSignifiers(textStr).join(', '));
                postStreamMessage(streamInfo, {
                    key: 'UpdateAdBlockBanner',
                    isMidroll: streamInfo.IsMidroll,
                    hasAds: streamInfo.IsShowingAd,
                    isStrippingAdSegments: false
                });
            }
            // This is an observation, not proof of ad delivery: some playlists omit the live label.
            if (!streamInfo.AdSegmentsSeenThisBreak && textStr.split(/\r?\n/).some(line => line.startsWith('#EXTINF') && !line.includes(',live'))) {
                streamInfo.AdSegmentsSeenThisBreak = true;
            }
            const retryingNativeAd = streamInfo.NativeAdFallback;
            if (retryingNativeAd) {
                if (Date.now() < streamInfo.NativeAdRetryAt) return serveNativeAd(streamInfo, textStr);
                streamInfo.NativeAdRetryAt = Date.now() + 12000;
                console.log('[AD DEBUG] Native ad fallback — bounded retry for clean backup');
            }
            const nativeAdPlaylist = SimulatedAdsDepth === 0 ? textStr : null;
            const requireCleanBackup = nativeAdPlaylist && (streamInfo.IsMidroll || retryingNativeAd);
            // Spoof ad-completion every ad-laden poll (not just break-start). Twitch
            // discloses each ad's DATERANGE only as that ad starts, so multi-ad pods
            // surface one ad per poll — notifyAdComplete dedups via SpoofedAdIds so
            // each ad is spoofed once across the break (full N/N coverage).
            if (!DisableAdSpoofing) {
                // Defer off the playlist critical path — synchronous matchAll + parse +
                // JSON.stringify here delays the modified-m3u8 return to the player
                // (ad-break stutter). Next tick is fine; spoof beacons aren't time-critical.
                // (GosuDRM TTV-AB v8.0.0 field finding on this same spoof code.)
                setTimeout(() => notifyAdComplete(textStr, streamInfo), 0);
            }
            if (!streamInfo.IsMidroll) {
                const lines = textStr.split(/\r?\n/);
                for (let i = 0; i < lines.length; i++) {
                    const line = lines[i];
                    if (line.startsWith('#EXTINF') && lines.length > i + 1) {
                        if (!line.includes(',live') && !streamInfo.RequestedAds.has(lines[i + 1])) {
                            // Only request one .ts file per .m3u8 request to avoid making too many requests
                            streamInfo.RequestedAds.add(lines[i + 1]);
                            fetch(lines[i + 1]).then((response) => response.blob()).catch(() => {});
                            break;
                        }
                    }
                }
            }
            const currentResolution = streamInfo.Urls[url];
            if (!currentResolution) {
                console.log('Ads will leak due to missing resolution info for ' + url);
                return retryingNativeAd ? serveNativeAd(streamInfo, textStr) : stripAdSegments(textStr, false, streamInfo, nativeAdPlaylist);
            }
            // AV1 parity: v68.5.0 added AV1 ('av0*') to the ModifiedM3U8 build on the master
            // side, but this media-playlist trigger still only matched hev/hvc — so a
            // native-AV1 stream built the AVC swap and then never reloaded onto it, playing
            // AV1 straight into the strip path. Ported from testing v674.
            const currentCodecFamily = videoCodecFamily(currentResolution.Codecs);
            const isEnhanced = currentCodecFamily === 'hevc' || currentCodecFamily === 'av1';
            const hasEnhancedSwap = isEnhanced && streamInfo.ModifiedM3U8;
            // Post-ad reload-loop guard: at end of break, IsUsingModifiedM3U8 is reset to false.
            // If post-ad continuation markers arrive within ~8s, the next ad-detect fires the
            // HEVC reload AGAIN because the !IsUsingModifiedM3U8 condition is satisfied — causing
            // a redundant player teardown/rebuild cycle ~seconds after the previous reload
            // already settled. Skip the reload if we just reloaded recently; the backup-stream
            // path will handle this break instead.
            const postAdReentryGuardMs = 8000;
            const recentlyReloaded = streamInfo.LastPlayerReload && (Date.now() - streamInfo.LastPlayerReload) < postAdReentryGuardMs;
            if (!retryingNativeAd && ((isEnhanced && !SkipPlayerReloadOnHevc) || AlwaysReloadPlayerOnAd) && streamInfo.ModifiedM3U8 && !streamInfo.IsUsingModifiedM3U8 && !recentlyReloaded) {
                streamInfo.IsUsingModifiedM3U8 = true;
                streamInfo.LastPlayerReload = Date.now();
                postStreamMessage(streamInfo, {
                    key: 'ReloadPlayer'
                });
            }
            // Sticky CSAI fast path: if a prior poll in THIS break already confirmed the break
            // is CSAI-only (all segments live on poll 1), stay on the fast path for the rest
            // of the break. stripAdSegments still handles any real EXTINF ad segments that
            // show up on later polls (they get cached and the fetch hook returns BLANK_MP4),
            // so ads are blocked even without the backup switch. Skipping backup search for
            // the whole CSAI break saves ~20 wasted fetches per break — the backup wouldn't
            // help anyway since every player type has the same CSAI ads. Flag is cleared
            // only at break end (IsShowingAd=false path).
            // Sticky CSAI escape hatch (PreferLowQualityBackup): if the sticky path has
            // been stuck in all-stripped state for too long (~8s), fall through to backup
            // search. Gives heavy-SSAI channels a way out of the sticky freeze by trying
            // Source backups + autoplay fallback instead of sitting in recovery loop.
            if (PreferLowQualityBackup && streamInfo.CsaiOnlyThisBreak && (streamInfo.ConsecutiveAllStrippedPolls || 0) >= 4) {
                const stuckPolls = streamInfo.ConsecutiveAllStrippedPolls;
                const recoveryCacheSize = streamInfo.RecoverySegments?.length || 0;
                const earlyReloadInfo = (streamInfo.EarlyReloadCount || 0) + '/' + Math.max(1, streamInfo.PodLength || 1);
                console.log('[AD DEBUG] Sticky CSAI escape hatch — stuck ' + stuckPolls + ' polls (~' + (stuckPolls * 2) + 's), EarlyReloadCount=' + earlyReloadInfo + ', recovery cache=' + recoveryCacheSize + ' segments, falling through to backup search');
                streamInfo.CsaiOnlyThisBreak = false;
                streamInfo.EscapeHatchFired = true;
            }
            // A CSAI-looking first poll is not proof that later polls remain live.
            if (streamInfo.CsaiOnlyThisBreak && /^#EXTINF:(?![^\r\n]*,live\s*$)[^\r\n]+$/m.test(textStr)) {
                streamInfo.CsaiOnlyThisBreak = false;
            }
            if (!retryingNativeAd && streamInfo.CsaiOnlyThisBreak && !streamInfo.IsUsingModifiedM3U8) {
                if (IsAdStrippingEnabled) {
                    textStr = stripAdSegments(textStr, false, streamInfo, nativeAdPlaylist);
                    if (streamInfo.NativeAdFallback) return textStr;
                }
                // This path returns before backup search, so it checks the shared reload budget here.
                if (streamInfo.EarlyReloadAwaitingResult) {
                    streamInfo.EarlyReloadAwaitingResult = false;
                    console.log('[AD DEBUG] Early reload result (sticky path): still ads — continuing recovery loop');
                    streamInfo.EarlyReloadTriggered = false;
                }
                triggerEarlyReloadIfNeeded(streamInfo, true);
                postStreamMessage(streamInfo, {
                    key: 'UpdateAdBlockBanner',
                    isMidroll: streamInfo.IsMidroll,
                    hasAds: streamInfo.IsShowingAd,
                    isStrippingAdSegments: streamInfo.IsStrippingAdSegments,
                    numStrippedAdSegments: streamInfo.NumStrippedAdSegments,
                    activeBackupPlayerType: null
                });
                return textStr;
            }
            // CSAI fast path: if all segments in the main stream are live, skip backup search.
            // CSAI ads are delivered outside the m3u8 — the main stream segments are clean.
            // Just strip tracking URLs and return the main stream directly, avoiding the
            // backup stream switch that causes a 20-40s rebuffer gap.
            const mainStreamLines = textStr.split(/\r?\n/);
            let hasNonLiveSegment = false;
            for (let i = 0; i < mainStreamLines.length; i++) {
                if (mainStreamLines[i].startsWith('#EXTINF') && !mainStreamLines[i].includes(',live')) {
                    hasNonLiveSegment = true;
                    break;
                }
            }
            // BackupSwapFirst (opt-in): skip sticky CSAI path entirely, always fall through to
            // backup search on ad detect. Mimics TTV-AB's backup-swap-first flow — avoids
            // MediaSource mixing from strip activity (no BLANK_MP4 injection, no recovery
            // segment replay), which users report produces fewer loading circles. Cost: extra
            // fetches on every ad break (token requests for each backup type tried).
            if (!retryingNativeAd && !hasNonLiveSegment && !streamInfo.IsUsingModifiedM3U8 && !BackupSwapFirst) {
                streamInfo.CsaiOnlyThisBreak = true;// Mark break as confirmed CSAI so subsequent polls stay on the fast path
                console.log('[AD DEBUG] CSAI fast path — all segments live, skipping backup search');
                if (IsAdStrippingEnabled) {
                    textStr = stripAdSegments(textStr, false, streamInfo);
                }
                postStreamMessage(streamInfo, {
                    key: 'UpdateAdBlockBanner',
                    isMidroll: streamInfo.IsMidroll,
                    hasAds: streamInfo.IsShowingAd,
                    isStrippingAdSegments: streamInfo.IsStrippingAdSegments,
                    numStrippedAdSegments: streamInfo.NumStrippedAdSegments,
                    activeBackupPlayerType: null
                });
                return textStr;
            }
            const backupSearchStart = Date.now();
            const backupSearchDeadline = backupSearchStart + (retryingNativeAd ? Math.min(BackupSearchTimeout, 1500) : BackupSearchTimeout);
            let backupColdTokenFetches = 0;// diag: cold-cache token round-trips this backup search (0 = warm — encodings cache hit)
            let backupPlayerType = null;
            let backupM3u8 = null;
            let selectedBackupQuality = 'unknown';
            let fallbackM3u8 = null;
            // When doing player reload there are a lot of requests which causes the backup stream to load in slow. Briefly prefer using a single version to prevent long delays
            const isDoingMinimalRequests = !retryingNativeAd && streamInfo.LastPlayerReload > Date.now() - PlayerReloadMinimalRequestsTime;
            const probedBackupTypes = new Set();// Types this search actually reached (FastAutoplayFirstTry arming)
            // Add autoplay (360p) as the last option before applying backup preferences.
            const playerTypesToTry = PreferLowQualityBackup ? [...BackupPlayerTypes, 'autoplay'] : [...BackupPlayerTypes];
            // Platform-specific experimental candidates are limited to preroll recovery.
            if (streamInfo.IsMidroll && PrerollOnlyBackupPlayerTypes) {
                for (let i = playerTypesToTry.length - 1; i >= 0; i--) {
                    if (PrerollOnlyBackupPlayerTypes.includes(playerTypesToTry[i])) playerTypesToTry.splice(i, 1);
                }
            }
            if (retryingNativeAd && playerTypesToTry.length > 0) {
                // Start with autoplay if enabled, then rotate the first probe so timeouts cannot starve later types.
                const first = (streamInfo.NativeAdRetryIndex++ + playerTypesToTry.length) % playerTypesToTry.length;
                playerTypesToTry.push(...playerTypesToTry.splice(0, first));
            } else if (streamInfo.PinnedBackupPlayerType) {
                const pinnedIndex = playerTypesToTry.indexOf(streamInfo.PinnedBackupPlayerType);
                if (pinnedIndex > 0) {
                    playerTypesToTry.splice(pinnedIndex, 1);
                    playerTypesToTry.unshift(streamInfo.PinnedBackupPlayerType);
                }
            }
            // FastAutoplayFirstTry: when the immediately prior break committed autoplay via
            // PreferLowQualityBackup escape hatch (all 4 Source types contaminated), this
            // channel is currently SSAI-uniform — Source-tier probes are wasted ~1.5s of
            // buffering. Try autoplay first instead. If autoplay is contaminated this time,
            // iteration falls through to the rest of playerTypesToTry as normal. If a
            // Source-tier type wins (channel recovered), the "Source committed" branch
            // below resets LastBreakUsedEscapeHatch so the next break does normal iteration.
            // Default on as of v67.1.0. Opt-out via twitchAdSolutions_fastAutoplayFirstTry=false.
            //
            // Periodic re-probe: every Nth consecutive fast-autoplay win, force a full
            // Source-tier probe to catch channel recovery (e.g., Twitch reverses universal
            // CSAI delivery). Without this, once a channel hits fast-autoplay it stays on
            // 360p for the entire session — Source-tier is never re-tested so we'd miss
            // a Source-clean break. Costs ~1.5-2s of probe-loop once every N breaks; N=5
            // means ~25-50min between re-probes at typical break density.
            if (!retryingNativeAd && FastAutoplayFirstTry && streamInfo.LastBreakUsedEscapeHatch && PreferLowQualityBackup) {
                const FastAutoplayReprobeInterval = 5;
                const consecutive = streamInfo.FastAutoplayConsecutive || 0;
                if (consecutive >= FastAutoplayReprobeInterval) {
                    // Re-probe: skip the autoplay reorder this break — let Source-tier be
                    // tested. Reset counter; if Source-tier still all ad-laden, the autoplay
                    // commit path below will set LastBreakUsedEscapeHatch=true again and the
                    // cycle resumes. If Source-tier wins, LastBreakUsedEscapeHatch clears.
                    streamInfo.FastAutoplayConsecutive = 0;
                    if (!streamInfo.LoggedFastAutoplayReprobeThisBreak) {
                        streamInfo.LoggedFastAutoplayReprobeThisBreak = true;
                        console.log('[AD DEBUG] Fast-autoplay re-probe — testing Source-tier after ' + consecutive + ' consecutive fast-autoplay breaks (channel-recovery check)');
                    }
                } else {
                    const autoplayIdx = playerTypesToTry.indexOf('autoplay');
                    if (autoplayIdx > 0) {
                        playerTypesToTry.splice(autoplayIdx, 1);
                        playerTypesToTry.unshift('autoplay');
                        if (!streamInfo.LoggedFastAutoplayThisBreak) {
                            streamInfo.LoggedFastAutoplayThisBreak = true;
                            console.log('[AD DEBUG] Fast-autoplay first-try — prior break exhausted Source-tier; probing autoplay first');
                        }
                    }
                }
            }
            // Real-time contamination reorder: on poll 2+ of a break, move types that were
            // already logged as ad-laden earlier in the same break to the end of iteration.
            // Lets untried/clean types (typically autoplay on SSAI-heavy channels like warn)
            // get tried first instead of re-checking types we already know are contaminated.
            // LoggedBackupAdsByType is populated below at the "also has ads" log site and
            // cleared at end-of-break, so this is per-break adaptive.
            if (!retryingNativeAd && streamInfo.LoggedBackupAdsByType && streamInfo.LoggedBackupAdsByType.size > 0) {
                const clean = [];
                const contam = [];
                for (const t of playerTypesToTry) {
                    if (streamInfo.LoggedBackupAdsByType.has(t)) contam.push(t);
                    else clean.push(t);
                }
                if (contam.length > 0 && clean.length > 0) {
                    playerTypesToTry.length = 0;
                    playerTypesToTry.push(...clean, ...contam);
                    if (!streamInfo.LoggedContamReorderThisBreak) {
                        streamInfo.LoggedContamReorderThisBreak = true;
                        console.log('[AD DEBUG] Contamination-aware reorder — trying [' + clean.join(', ') + '] before known-contaminated [' + contam.join(', ') + ']');
                    }
                }
            }
            // Minimal requests take the first type that returns a playlist. That used to be a fixed
            // list index (2, once 'autoplay'), which after the reorders above was an arbitrary type and
            // skipped the pinned one. Stay on the type this break already committed (warm cache, no
            // source change); otherwise the head of the order built above is used.
            // Keep a playable autoplay backup for the rest of the break.
            const prioritizeAutoplay = SimulatedAdsDepth === 0 && !retryingNativeAd && streamInfo.ActiveBackupPlayerType === 'autoplay';
            if (isDoingMinimalRequests || prioritizeAutoplay) {
                const committedIndex = streamInfo.LastCommittedBackupPlayerType ? playerTypesToTry.indexOf(streamInfo.LastCommittedBackupPlayerType) : -1;
                if (committedIndex > 0) {
                    playerTypesToTry.splice(committedIndex, 1);
                    playerTypesToTry.unshift(streamInfo.LastCommittedBackupPlayerType);
                }
            }
            for (let playerTypeIndex = 0; !backupM3u8 && playerTypeIndex < playerTypesToTry.length && Date.now() < backupSearchDeadline && Date.now() >= streamInfo.BackupRetryAt; playerTypeIndex++) {
                const playerType = playerTypesToTry[playerTypeIndex];
                const realPlayerType = playerType.replace('-CACHED', '');
                const failedAt = streamInfo.FailedBackupPlayerTypes.get(realPlayerType);
                // 5s (was 15s): in the CSAI-flip world a contaminated backup type can
                // recover within seconds; the 15s lockout kept us off a now-clean type far
                // too long (TTV-AB/GosuDRM v8.0.0 "reduced ad-induced stalling"). Tradeoff:
                // ~3x more retry fetches — watched via the cold/warm token-fetch log (#228).
                if (failedAt && (Date.now() - failedAt) < 5000) {
                    continue;
                }
                const isFullyCachedPlayerType = playerType != realPlayerType;
                probedBackupTypes.add(realPlayerType);
                for (let i = 0; i < 2 && Date.now() < backupSearchDeadline; i++) {
                    // This caches the m3u8 if it doesn't have ads. If the already existing cache has ads it fetches a new version (second loop)
                    let isFreshM3u8 = false;
                    let encodingsM3u8 = streamInfo.BackupEncodingsM3U8Cache[playerType];
                    if (!encodingsM3u8) {
                        isFreshM3u8 = true;
                        backupColdTokenFetches++;
                        try {
                            postStreamMessage(streamInfo, { key: 'TASDiagnostic', event: 'backup-attempt', playerType: realPlayerType });
                            const accessTokenResponse = await getAccessToken(streamInfo.ChannelName, realPlayerType, Math.min(BackupRequestTimeout, backupSearchDeadline - Date.now()));
                            if (accessTokenResponse.status === 200) {
                                const accessToken = await accessTokenResponse.json();
                                // Twitch returns streamPlaybackAccessToken in two observed shapes:
                                //   { data: { streamPlaybackAccessToken: {...} } } (most player types)
                                //   { streamPlaybackAccessToken: {...} } (flatter, observed for 'embed')
                                // Accept either. Field-observed silently dropping embed backup otherwise.
                                const spat = accessToken?.data?.streamPlaybackAccessToken || accessToken?.streamPlaybackAccessToken;
                                if (!spat) {
                                    const errInfo = accessToken?.errors ? ' errors: ' + JSON.stringify(accessToken.errors).substring(0, 300) : '';
                                    console.log('[AD DEBUG] GQL response missing streamPlaybackAccessToken for ' + realPlayerType + '. Response keys: ' + JSON.stringify(Object.keys(accessToken || {})) + errInfo);
                                    streamInfo.FailedBackupPlayerTypes.set(realPlayerType, Date.now());
                                    streamInfo.ConsecutiveTokenFetchFailures = (streamInfo.ConsecutiveTokenFetchFailures || 0) + 1;
                                    if (streamInfo.ConsecutiveTokenFetchFailures >= 3 && !streamInfo.LoggedTokenFailureStreak) {
                                        streamInfo.LoggedTokenFailureStreak = true;
                                        console.log('[AD DEBUG] Token fetch failed ' + streamInfo.ConsecutiveTokenFetchFailures + ' times consecutively across player types — possible Twitch detection / integrity rotation / rate limiting');
                                    }
                                    continue;
                                }
                                const urlInfo = new URL('https://usher.ttvnw.net/api/' + (V2API ? 'v2/' : '') + 'channel/hls/' + streamInfo.ChannelName + '.m3u8' + streamInfo.UsherParams);
                                urlInfo.searchParams.set('sig', spat.signature);
                                urlInfo.searchParams.set('token', spat.value);
                                const usherCandidate = parseBackupCandidate(playerType);
                                if (usherCandidate.hasPlatformSuffix) urlInfo.searchParams.set('player_type', usherCandidate.playerType);
                                const encodingsM3u8Response = await fetchPlaylist(urlInfo.href, realFetch, Math.min(BackupRequestTimeout, backupSearchDeadline - Date.now()));
                                if (encodingsM3u8Response) {
                                    encodingsM3u8 = streamInfo.BackupEncodingsM3U8Cache[playerType] = encodingsM3u8Response;
                                    // Reset detection diagnostic counter on success — token fetched, m3u8 fetched.
                                    streamInfo.ConsecutiveTokenFetchFailures = 0;
                                    streamInfo.LoggedTokenFailureStreak = false;
                                } else {
                                    console.log('[AD DEBUG] No valid backup master playlist for ' + realPlayerType);
                                }
                            } else {
                                let errorBody = '';
                                try { errorBody = ' — ' + (await accessTokenResponse.text()).substring(0, 200); } catch {}
                                console.log('[AD DEBUG] Access token HTTP ' + accessTokenResponse.status + ' for ' + realPlayerType + (accessTokenResponse.status === 403 ? ' (integrity: ' + (ClientIntegrityHeader ? 'present' : 'missing') + ')' : '') + errorBody);
                                streamInfo.FailedBackupPlayerTypes.set(realPlayerType, Date.now());
                                streamInfo.ConsecutiveTokenFetchFailures = (streamInfo.ConsecutiveTokenFetchFailures || 0) + 1;
                                if (streamInfo.ConsecutiveTokenFetchFailures >= 3 && !streamInfo.LoggedTokenFailureStreak) {
                                    streamInfo.LoggedTokenFailureStreak = true;
                                    console.log('[AD DEBUG] Token fetch failed ' + streamInfo.ConsecutiveTokenFetchFailures + ' times consecutively across player types — possible Twitch detection / integrity rotation / rate limiting');
                                }
                            }
                        } catch (err) {
                            console.log('[AD DEBUG] Access token failed for ' + realPlayerType + ': ' + err.message);
                            streamInfo.FailedBackupPlayerTypes.set(realPlayerType, Date.now());
                            streamInfo.ConsecutiveTokenFetchFailures = (streamInfo.ConsecutiveTokenFetchFailures || 0) + 1;
                            if (streamInfo.ConsecutiveTokenFetchFailures >= 3 && !streamInfo.LoggedTokenFailureStreak) {
                                streamInfo.LoggedTokenFailureStreak = true;
                                console.log('[AD DEBUG] Token fetch failed ' + streamInfo.ConsecutiveTokenFetchFailures + ' times consecutively across player types — possible Twitch detection / integrity rotation / rate limiting');
                            }
                        }
                    }
                    if (encodingsM3u8) {
                        try {
                            const streamM3u8Url = getStreamUrlForResolution(encodingsM3u8, currentResolution, streamInfo);
                            const backupLines = encodingsM3u8.split(/\r?\n/);
                            const backupAttributes = parseAttributes(backupLines[backupLines.indexOf(streamM3u8Url) - 1]);
                            const backupQuality = backupAttributes.RESOLUTION || 'unknown';
                            const streamM3u8Response = await fetchPlaylist(streamM3u8Url, realFetch, Math.min(BackupRequestTimeout, backupSearchDeadline - Date.now()), true);
                            if (streamM3u8Response) {
                                let m3u8Text = streamM3u8Response;
                                if (m3u8Text) {
                                    let backupHasAds = hasAdTags(m3u8Text);
                                    if (backupHasAds && !streamInfo.LoggedBackupAdsByType?.has(playerType)) {
                                        streamInfo.LoggedBackupAdsByType ??= new Set();
                                        streamInfo.LoggedBackupAdsByType.add(playerType);
                                        console.log('[AD DEBUG] Backup stream (' + playerType + ') also has ads');
                                    }
                                    // A 360p backup can retain an ad prefix after live media returns.
                                    if (SimulatedAdsDepth === 0 && realPlayerType === 'autoplay' && backupQuality.endsWith('x360') &&
                                        currentCodecFamily !== 'unknown' && videoCodecFamily(backupAttributes.CODECS) === currentCodecFamily &&
                                        !isCleanAdBackup(m3u8Text)) {
                                        const released = releaseHeldAdPlaylist(m3u8Text);
                                        if (released && isCleanAdBackup(released.text)) {
                                            m3u8Text = released.text;
                                            backupHasAds = false;
                                        }
                                    }
                                    // While the player is polling an enhanced variant, only splice
                                    // verified live media in the same codec family.
                                    if ((requireCleanBackup || (prioritizeAutoplay && realPlayerType === 'autoplay')) && (!isCleanAdBackup(m3u8Text)
                                        || (hasEnhancedSwap && videoCodecFamily(backupAttributes.CODECS) !== currentCodecFamily))) {
                                        streamInfo.BackupEncodingsM3U8Cache[playerType] = null;
                                        if (isFreshM3u8) break;
                                        continue;
                                    }
                                    if (playerType == FallbackPlayerType) {
                                        fallbackM3u8 = m3u8Text;
                                    }
                                    if ((!backupHasAds && (SimulatedAdsDepth == 0 || playerTypeIndex >= SimulatedAdsDepth - 1)) || (!fallbackM3u8 && playerTypeIndex >= playerTypesToTry.length - 1)) {
                                        if ((streamInfo.ConsecutiveAllStrippedPolls || 0) >= 1 && !backupHasAds) {
                                            const prevType = streamInfo.LastCommittedBackupPlayerType;
                                            if (prevType && prevType !== playerType) {
                                                console.log('[AD DEBUG] Cycle switched to different clean type (' + playerType + ', was ' + prevType + ') during all-stripped recovery');
                                                // Only mark as cycle-rescued when we ACTUALLY switched player types.
                                                // Natural recovery (same type became clean) still needs the end-of-break
                                                // reload to refresh the player buffer — skipping it leaves the player
                                                // stuck with low buffer and the buffer monitor unable to recover.
                                                streamInfo.CycleRescuedThisBreak = true;
                                            } else {
                                                console.log('[AD DEBUG] Same backup type (' + playerType + ') became clean during freeze — natural recovery');
                                            }
                                        }
                                        backupPlayerType = playerType;
                                        backupM3u8 = m3u8Text;
                                        selectedBackupQuality = backupQuality;
                                        break;
                                    }
                                    if (isFullyCachedPlayerType || isDoingMinimalRequests) {
                                        backupPlayerType = playerType;
                                        backupM3u8 = m3u8Text;
                                        selectedBackupQuality = backupQuality;
                                        break;
                                    }
                                    // Cycle through all player types looking for a clean backup. Only commit
                                    // an ad-laden backup as a last resort when we've exhausted all options.
                                    // PR #89 previously committed the first ad-laden type immediately — that
                                    // caused the v58 freeze regression (issue #112) because the strip+recovery
                                    // loop would engage even when a clean alternate was available on another
                                    // player type.
                                    if (backupHasAds && playerTypeIndex >= playerTypesToTry.length - 1) {
                                        console.log('[AD DEBUG] All backup player types ad-laden — taking ' + playerType + ' as a last-resort candidate');
                                        backupPlayerType = playerType;
                                        backupM3u8 = m3u8Text;
                                        selectedBackupQuality = backupQuality;
                                        break;
                                    }
                                }
                            } else {
                                console.log('[AD DEBUG] No valid backup media playlist for ' + playerType);
                            }
                        } catch (err) {
                            console.log('[AD DEBUG] Backup stream error for ' + playerType + ': ' + err.message);
                        }
                    }
                    streamInfo.BackupEncodingsM3U8Cache[playerType] = null;
                    if (isFreshM3u8) {
                        break;
                    }
                }
            }
            if (!backupM3u8 && fallbackM3u8) {
                // Don't fall back to a type we've already marked contaminated this break.
                // Without this guard, when all Source types go ad-laden mid-break the iteration
                // ends with no clean commit AND fallbackM3u8 still pointing at FallbackPlayerType's
                // ad-laden m3u8 — we'd silently re-commit the same contaminated site on every poll
                // (no "Blocking ads" log because ActiveBackupPlayerType unchanged), and the user
                // sees the full ad pod with no indication of failure. Better to leave backupM3u8
                // null and let the "No ad-free backup stream found" log fire so it's visible.
                if (streamInfo.LoggedBackupAdsByType && streamInfo.LoggedBackupAdsByType.has(FallbackPlayerType)) {
                    console.log('[AD DEBUG] Skipping fallback to ' + FallbackPlayerType + ' — marked contaminated this break (' + [...streamInfo.LoggedBackupAdsByType].join(', ') + ' all ad-laden)');
                } else {
                    backupPlayerType = FallbackPlayerType;
                    backupM3u8 = fallbackM3u8;
                }
            }
            // Stale-commit guard: multiple processM3U8 calls can be in flight concurrently for
            // the same streamInfo (one per m3u8 poll). If this backup search started during the
            // ad break but completed AFTER a later poll already ran the end-of-break reset
            // (IsShowingAd = false, ActiveBackupPlayerType = null), committing the backup here
            // would overwrite the cleared state and feed stale playlist data to the player,
            // causing buffer reconciliation failures and a forced reload. Check IsShowingAd
            // here to discard stale results.
            if (Date.now() >= streamInfo.BackupRetryAt) {
                streamInfo.BackupRetryAt = backupM3u8 ? 0 : Date.now() + BackupRetryDelay;
            }
            if (!backupM3u8) {
                console.log('[AD DEBUG] No ad-free backup stream found — ads may leak. Probed: ' + ([...probedBackupTypes].join(', ') || 'none'));
            }
            if (retryingNativeAd) {
                if (!backupM3u8 || !isCleanAdBackup(backupM3u8) || !streamInfo.IsShowingAd) {
                    // A deadline can leave the remaining types untested. Resume the
                    // rotation after the normal search backoff, while native playback continues.
                    if (!backupM3u8 && Date.now() >= backupSearchDeadline) streamInfo.NativeAdRetryAt = streamInfo.BackupRetryAt;
                    return serveNativeAd(streamInfo, textStr);
                }
                streamInfo.NativeAdFallback = false;
                streamInfo.NativeAdRetryAt = 0;
            }
            const useBackup = backupM3u8 && streamInfo.IsShowingAd;
            if (useBackup) textStr = backupM3u8;
            const stripEnhanced = hasEnhancedSwap && !(useBackup && requireCleanBackup);
            if (IsAdStrippingEnabled || stripEnhanced) {
                textStr = stripAdSegments(textStr, stripEnhanced, streamInfo, nativeAdPlaylist);
                if (streamInfo.NativeAdFallback) return textStr;
            } else if (!backupM3u8) {
                console.log('[AD DEBUG] Ad stripping disabled and no backup — ads WILL show');
            }
            if (useBackup) {
                if (retryingNativeAd) {
                    console.log('[AD DEBUG] Native ad fallback recovered — switching to verified live backup');
                }
                postStreamMessage(streamInfo, { key: 'TASDiagnostic', event: 'backup-selected', playerType: backupPlayerType, quality: selectedBackupQuality, durationMs: Date.now() - backupSearchStart });
                streamInfo.LastCommittedBackupPlayerType = backupPlayerType;
                if (streamInfo.ActiveBackupPlayerType != backupPlayerType) {
                    streamInfo.ActiveBackupPlayerType = backupPlayerType;
                    const sourceQualityTypes = ['embed', 'site', 'popout'];
                    // Never pin 'autoplay'. PreferLowQualityBackup keeps autoplay as the LAST
                    // entry in playerTypesToTry so the iteration-end last-resort branch can
                    // commit it when all Source types are ad-laden. Pinning autoplay would
                    // move it to position 0, which makes the last-resort branch commit a
                    // different ad-laden Source type at the new last position instead — user
                    // gets a Source-tier ad-marked backup (strip+recovery path engages,
                    // freezes likely) instead of the intended 360p clean autoplay backup.
                    if (!hasAdTags(backupM3u8) &&
                        ((PinBackupPlayerType && backupPlayerType !== 'autoplay') || sourceQualityTypes.includes(backupPlayerType))) {
                        streamInfo.PinnedBackupPlayerType = backupPlayerType;
                    }
                    console.log(`[AD DEBUG] Blocking${(streamInfo.IsMidroll ? ' midroll ' : ' ')}ads (${backupPlayerType}) — backup found in ${Date.now() - backupSearchStart}ms${backupColdTokenFetches > 0 ? ` (cold cache: ${backupColdTokenFetches} token fetch${backupColdTokenFetches > 1 ? 'es' : ''})` : ' (warm cache)'}`);
                    if (streamInfo.EscapeHatchFired) {
                        const qualityTier = backupPlayerType === 'autoplay' ? '360p' : 'Source';
                        console.log('[AD DEBUG] Post-escape backup: ' + backupPlayerType + ' (' + qualityTier + ') — recovered from sticky-path freeze');
                    } else if (backupPlayerType === 'autoplay' && PreferLowQualityBackup) {
                        const sourceTried = streamInfo.LoggedBackupAdsByType?.size || 0;
                        if (sourceTried === 0) {
                            console.log('[AD DEBUG] Autoplay backup committed — 360p pinned from prior break (PreferLowQualityBackup)');
                            // Fast-autoplay won without testing Source-tier — increment re-probe counter
                            streamInfo.FastAutoplayConsecutive = (streamInfo.FastAutoplayConsecutive || 0) + 1;
                        } else {
                            console.log('[AD DEBUG] Autoplay backup committed — 360p fallback after ' + sourceTried + ' Source type(s) ad-laden (PreferLowQualityBackup)');
                        }
                        // FastAutoplayFirstTry: flag the channel as SSAI-uniform when no Source type
                        // was usable this break: at least one was ad-laden and every other one was
                        // ad-laden, failed its token fetch or returned no playlist. This was a literal
                        // "4 ad-laden" count, which a type that only ever fails (see the 'embed' note
                        // on BackupPlayerTypes) kept at 3, so the fast path never armed. The "0
                        // sourceTried" case (pinned from prior break) doesn't add new information.
                        const adLadenTypes = streamInfo.LoggedBackupAdsByType;
                        const sourceExhausted = BackupPlayerTypes.some(t => adLadenTypes?.has(t))
                            && BackupPlayerTypes.every(t => adLadenTypes?.has(t) || streamInfo.FailedBackupPlayerTypes.has(t) || probedBackupTypes.has(t));
                        if (FastAutoplayFirstTry && sourceExhausted) {
                            streamInfo.LastBreakUsedEscapeHatch = true;
                            // Full probe just ran — reset re-probe counter (we just tested Source-tier)
                            streamInfo.FastAutoplayConsecutive = 0;
                        }
                    } else if (FastAutoplayFirstTry && backupPlayerType !== 'autoplay') {
                        // Source-tier type committed cleanly — channel recovered. Reset the
                        // SSAI-uniform signal so next break does normal iteration. Also reset
                        // the re-probe counter since we just got a Source-tier win.
                        streamInfo.LastBreakUsedEscapeHatch = false;
                        streamInfo.FastAutoplayConsecutive = 0;
                    }
                }
            } else if (backupM3u8) {
                console.log('[AD DEBUG] Discarded stale backup commit (' + backupPlayerType + ', ' + (Date.now() - backupSearchStart) + 'ms) — break ended during search');
            }
            // Log reload outcome on the poll after early reload triggered
            if (streamInfo.EarlyReloadAwaitingResult) {
                streamInfo.EarlyReloadAwaitingResult = false;
                if (textStr.includes(',live') && streamInfo.IsStrippingAdSegments) {
                    console.log('[AD DEBUG] Early reload result: partial — some live segments returned');
                } else if (!streamInfo.IsStrippingAdSegments) {
                    console.log('[AD DEBUG] Early reload result: clean — freeze ended');
                    // Reset trigger flag so subsequent freezes within the same pod can re-fire (bounded by EarlyReloadCount/PodLength)
                    streamInfo.EarlyReloadTriggered = false;
                } else {
                    console.log('[AD DEBUG] Early reload result: still ads — continuing recovery loop');
                    streamInfo.EarlyReloadTriggered = false;
                }
            }
            // Early reload during prolonged freeze: if we've been looping recovery segments
            // for N+ polls (~Nx2s), trigger a reload to attempt fresh content. Bounded to one
            // reload per ad in the pod (e.g. 2-ad pod = up to 2 early reloads).
            triggerEarlyReloadIfNeeded(streamInfo);
        } else if (streamInfo.IsShowingAd) {
            // Mark first candidate-end timestamp on the first clean poll seen this break,
            // so the slow-path max-wait gate below can fire even if subsequent polls bounce
            // back to ad-marked. The bounce-tolerant haveAdTags reset keeps this alive
            // across short flips. Mirrors TTV-AB v6.6.7 #1.
            if (!streamInfo.PendingAdEndAt) {
                streamInfo.PendingAdEndAt = Date.now();
            }
            const sequenceMatch = textStr.match(/^#EXT-X-MEDIA-SEQUENCE:(\d+)/m);
            const sequence = sequenceMatch ? Number(sequenceMatch[1]) : null;
            const signature = textStr.split(/\r?\n/).filter(line => line && !line.startsWith('#')).join('\n');
            const hadCleanPlaylist = streamInfo.LastCleanSignature !== null;
            // Twitch can renumber a native playlist mid-break (e.g. after the session moves to
            // another origin or a fresh-token reload): same URL, LOWER media sequence. A strict
            // "sequence > last" test then never passes again until the new numbers overtake the
            // old ones, so CleanPlaylistCount and HasAdvancedCleanPlaylist stay stuck, the break
            // never ends, and the post-ad reset never runs — the stream stays frozen on the
            // backup/strip path. Restart the baseline instead. Mirrors GosuDRM/TTV-AB 25.0.1 (#96).
            if (sequence !== null && streamInfo.LastCleanSequence !== null && sequence < streamInfo.LastCleanSequence) {
                console.log('[AD DEBUG] Native playlist renumbered during ad-end check (' + streamInfo.LastCleanSequence + ' -> ' + sequence + ') — restarting clean-playlist baseline');
                streamInfo.LastCleanSequence = sequence;
                streamInfo.LastCleanSignature = signature;
                streamInfo.LastCandidateCleanAt = Date.now();
                streamInfo.CleanPlaylistCount = 1;
            }
            const advanced = sequence !== null && streamInfo.LastCleanSequence !== null
                ? sequence > streamInfo.LastCleanSequence
                : signature !== streamInfo.LastCleanSignature;
            if (!hadCleanPlaylist || advanced) {
                streamInfo.CleanPlaylistCount++;
                streamInfo.LastCandidateCleanAt = Date.now();
                streamInfo.HasAdvancedCleanPlaylist ||= hadCleanPlaylist && advanced;
                streamInfo.LastCleanSequence = sequence;
                streamInfo.LastCleanSignature = signature;
            }
            // Check if the current playlist has live segments — if not, backup stream is dead
            const hasLiveSegments = textStr.includes(',live');
            // Independent slow-path max-wait escalation — ends the visible ad cycle even when
            // marker bouncing keeps CleanPlaylistCount below threshold. Without this, the player
            // could be wedged on backup indefinitely on channels where Twitch flips markers
            // in/out faster than 3 consecutive clean polls can land. Mirrors TTV-AB v6.6.7 #4
            // ("Decoupled Slow-Path Recovery from Clean-Count").
            const adEndMaxWaitMs = 12000;
            const elapsedSinceCandidate = Date.now() - streamInfo.PendingAdEndAt;
            const slowPathReady = streamInfo.PendingAdEndAt > 0 && elapsedSinceCandidate >= adEndMaxWaitMs && streamInfo.HasAdvancedCleanPlaylist;
            // Require 3 advancing clean playlists before declaring ad-end. Previously only 1
            // when NumStrippedAdSegments === 0 (CSAI-only / backup-swap path) and 2 otherwise,
            // which let brief clean windows during ongoing breaks flip IsShowingAd false
            // prematurely on SSAI-uniform channels. TTV-AB hit the same false-positive at 2
            // probes and bumped to 3 in v6.6.7 ("Ad-End Re-Entry Stability") — Twitch can
            // serve a clean playlist mid-break before re-injecting markers, and 2 polls
            // (~4s) wasn't always enough to ride out the bounce.
            if (streamInfo.CleanPlaylistCount >= 3 || !hasLiveSegments || slowPathReady) {
                if (slowPathReady && streamInfo.CleanPlaylistCount < 3) {
                    console.log('[AD DEBUG] Slow-path ad-end escalation — ' + (streamInfo.AdEndBounceCount || 0) + ' marker bounces, ' + (elapsedSinceCandidate / 1000).toFixed(1) + 's since first clean poll');
                }
                if (!hasLiveSegments) {
                    console.log('[AD DEBUG] Backup stream has no live segments — forcing immediate reload');
                }
                const adBreakDurationSec = streamInfo.AdBreakStartedAt ? ((Date.now() - streamInfo.AdBreakStartedAt) / 1000).toFixed(1) : '?';
                console.log('[AD DEBUG] Finished blocking ads — stripped ' + streamInfo.NumStrippedAdSegments + ' ad segments, duration: ' + adBreakDurationSec + 's');
                if (streamInfo.TotalAllStrippedPolls > 0) {
                    const reloadInfo = streamInfo.EarlyReloadAtPoll ? ', early reload at poll ' + streamInfo.EarlyReloadAtPoll : '';
                    const wallClockFreeze = streamInfo.FreezeStartedAt ? ((Date.now() - streamInfo.FreezeStartedAt) / 1000).toFixed(1) + 's wall-clock' : 'unknown';
                    console.log('[AD DEBUG] Ad break stats: ' + streamInfo.TotalAllStrippedPolls + ' all-stripped polls, freeze duration: ' + wallClockFreeze + reloadInfo);
                }
                const hadStrippedSegments = streamInfo.NumStrippedAdSegments > 0;
                if (!hadStrippedSegments) {
                    console.log('[AD DEBUG] Ad break ended with 0 segments stripped; ' + (streamInfo.AdSegmentsSeenThisBreak ? 'non-live segments observed' : 'no non-live segments observed') + (streamInfo.LastCommittedBackupPlayerType ? '; backup committed: ' + streamInfo.LastCommittedBackupPlayerType : '; no backup committed') + (streamInfo.NativeAdUsedThisBreak ? '; native fallback used (ads may have played)' : ''));
                }
                streamInfo.AdSegmentsSeenThisBreak = false;
                const totalAllStrippedPolls = streamInfo.TotalAllStrippedPolls;
                // Only count toward false-positive guard if the m3u8 lacked high-confidence ad markers.
                // Confirmed ads (with X-TV-TWITCH-AD-AD-SESSION-ID etc.) that produce 0 strips are real ads
                // we successfully avoided via clean backup — not false positives.
                if (!hadStrippedSegments && !streamInfo.HasConfirmedAdAttrs) {
                    streamInfo.ConsecutiveZeroStripBreaks++;
                    if (streamInfo.ConsecutiveZeroStripBreaks >= 3) {
                        console.log('[AD DEBUG] Warning: ' + streamInfo.ConsecutiveZeroStripBreaks + ' consecutive unconfirmed ad breaks with 0 segments stripped — possible false positive from ad signifiers');
                    }
                } else {
                    // Reset is symmetric with the increment guard above — any positive "break
                    // was handled cleanly" signal resets the false-positive history. Previously
                    // only stripped>0 reset the counter, which let stale suspicious history
                    // bleed across legitimately-handled backup-swap breaks (0 stripped + real
                    // ad attrs) and trigger the warning on partially-stale state.
                    streamInfo.ConsecutiveZeroStripBreaks = 0;
                }
                streamInfo.IsShowingAd = false;
                streamInfo.NativeAdFallback = false;
                streamInfo.NativeAdRetryAt = 0;
                streamInfo.NativeAdUsedThisBreak = false;
                streamInfo.IsStrippingAdSegments = false;
                streamInfo.NumStrippedAdSegments = 0;
                streamInfo.ActiveBackupPlayerType = null;
                streamInfo.RequestedAds?.clear?.();
                streamInfo.SpoofedAdIds?.clear?.();// New break = fresh ad-spoof dedup set
                streamInfo.FailedBackupPlayerTypes?.clear?.();
                streamInfo.BackupRetryAt = 0;
                streamInfo.LoggedCodecMismatchThisBreak = false;
                streamInfo.LoggedCodecUnknownThisBreak = false;
                if (streamInfo.LoggedBackupAdsByType) streamInfo.LoggedBackupAdsByType.clear();
                streamInfo.LoggedContamReorderThisBreak = false;
                streamInfo.CleanPlaylistCount = 0;
                resetAdEndTracking(streamInfo);
                streamInfo.ConsecutiveAllStrippedPolls = 0;
                streamInfo.EarlyReloadTriggered = false;
                streamInfo.EarlyReloadAwaitingResult = false;
                streamInfo.EarlyReloadAtPoll = 0;
                streamInfo.TotalAllStrippedPolls = 0;
                streamInfo.CsaiOnlyThisBreak = false;
                streamInfo.EscapeHatchFired = false;
                streamInfo.HasLoggedAdAttributes = false;
                streamInfo.HasLoggedUnknownSignifiers = false;
                streamInfo.LoggedFastAutoplayThisBreak = false;
                streamInfo.LoggedFastAutoplayReprobeThisBreak = false;
                // Reload cooldown: ReloadCooldownSeconds since the last player reload of any kind, tripled
                // after 3+ end-of-break reloads in 5 minutes. These values were computed but never applied,
                // so the setting did nothing. Inside the window the end-of-break reload becomes pause/play.
                // Restoring the original variants after a codec swap or autoplay backup requires
                // a reload with a fresh token. 0 disables the cooldown for other reloads.
                if (!streamInfo.ReloadTimestamps) streamInfo.ReloadTimestamps = [];
                streamInfo.ReloadTimestamps = streamInfo.ReloadTimestamps.filter(t => Date.now() - t < 300000);
                const recentReloads = streamInfo.ReloadTimestamps.length;
                const effectiveCooldown = recentReloads >= 3 ? ReloadCooldownSeconds * 3 : ReloadCooldownSeconds;
                const restoreOriginalStream = streamInfo.IsUsingModifiedM3U8 || streamInfo.LastCommittedBackupPlayerType === 'autoplay';
                const tooSoonSinceLastReload = effectiveCooldown > 0 && !!streamInfo.LastPlayerReload && (Date.now() - streamInfo.LastPlayerReload) < (effectiveCooldown * 1000);
                const skipReloadForCooldown = () => {
                    console.log('[AD DEBUG] Skipping end-of-break reload — last reload was ' + ((Date.now() - streamInfo.LastPlayerReload) / 1000).toFixed(0) + 's ago (cooldown: ' + effectiveCooldown + 's' + (recentReloads >= 3 ? ', auto-escalated from ' + recentReloads + ' reloads in 5min' : '') + ') — pause/play instead');
                    postStreamMessage(streamInfo, { key: 'PauseResumePlayer' });
                };
                if (restoreOriginalStream) {
                    console.log('[AD DEBUG] End-of-break reload: restoring original stream variants');
                    streamInfo.IsUsingModifiedM3U8 = false;
                    streamInfo.LastPlayerReload = Date.now();
                    streamInfo.ReloadTimestamps.push(streamInfo.LastPlayerReload);
                    postStreamMessage(streamInfo, { key: 'ReloadPlayer', kind: 'early' });
                } else if (!hadStrippedSegments) {
                    if (!streamInfo.LastCommittedBackupPlayerType) {
                        console.log('[AD DEBUG] Clearing backup without player action');
                    }
                    // If a backup was committed during this break (escape hatch
                    // or cycle rescue that didn't meet cycleRescuedCleanly criteria), the
                    // MediaSource buffer has accumulated mixed-source segments (backup-fetched
                    // via alternate player-type access token + native-fetched). Mixing can
                    // cause audio/video track timestamps to diverge, and without a reload the
                    // drift compounds across subsequent escape-hatch breaks. Force a hard reload
                    // to flush the MediaSource buffer + refresh the access token.
                    if (streamInfo.LastCommittedBackupPlayerType && tooSoonSinceLastReload) {
                        skipReloadForCooldown();
                    } else if (streamInfo.LastCommittedBackupPlayerType) {
                        console.log('[AD DEBUG] End-of-break reload: ' + streamInfo.LastCommittedBackupPlayerType + ' — flushing MediaSource to prevent A/V desync accumulation');
                        streamInfo.LastPlayerReload = Date.now();
                        streamInfo.ReloadTimestamps.push(Date.now());
                        postStreamMessage(streamInfo, { key: 'ReloadPlayer', kind: 'early' });
                    }
                } else {
                    // Skip end-of-break reload when cycle rescue handled the break cleanly:
                    // a freeze of ≤2 polls (~4s) was resolved by switching to a clean backup,
                    // and no early reload was needed. The player is on a healthy backup stream
                    // — reloading just to return to the canonical player type causes an unnecessary
                    // ~1-2s loading circle.
                    const cycleRescuedCleanly = streamInfo.CycleRescuedThisBreak &&
                        (totalAllStrippedPolls || 0) <= 2 &&
                        (streamInfo.EarlyReloadCount || 0) === 0;
                    if (cycleRescuedCleanly) {
                        console.log('[AD DEBUG] Cycle rescue handled the break cleanly — skipping end-of-break reload');
                    }
                    if (ReloadPlayerAfterAd && !cycleRescuedCleanly && !tooSoonSinceLastReload) {
                        streamInfo.ReloadTimestamps.push(Date.now());
                        streamInfo.LastPlayerReload = Date.now();
                        // Hard reload when buffer may be dirty from strip or m3u8 modification —
                        // soft reload preserves the existing MediaSource buffer, and any
                        // timestamp weirdness from strip/BLANK_MP4/recovery injection persists
                        // across it, causing audio/video desync over time.
                        postStreamMessage(streamInfo, {
                            key: 'ReloadPlayer',
                            kind: 'early'
                        });
                    } else if (tooSoonSinceLastReload && ReloadPlayerAfterAd && !cycleRescuedCleanly) {
                        skipReloadForCooldown();
                    } else {
                        postStreamMessage(streamInfo, {
                            key: 'PauseResumePlayer'
                        });
                    }
                }
            }
        }
        if (streamInfo.NativeAdFallback) return serveNativeAd(streamInfo, textStr);
        postStreamMessage(streamInfo, {
            key: 'UpdateAdBlockBanner',
            isMidroll: streamInfo.IsMidroll,
            hasAds: streamInfo.IsShowingAd,
            isStrippingAdSegments: streamInfo.IsStrippingAdSegments,
            numStrippedAdSegments: streamInfo.NumStrippedAdSegments,
            activeBackupPlayerType: streamInfo.ActiveBackupPlayerType
        });
        return textStr;
    }
    function parseAttributes(str) {
        if (!str) return {};
        // Normalize: always pass only attribute section
        if (str.charCodeAt(0) === 35) { // '#'
            const idx = str.indexOf(':');
            if (idx !== -1) str = str.slice(idx + 1);
        }
        return Object.fromEntries(
            str.split(/(?:^|,)((?:[^=]*)=(?:"[^"]*"|[^,]*))/)
            .filter(Boolean)
            .map(x => {
                const idx = x.indexOf('=');
                const key = x.substring(0, idx);
                const value = x.substring(idx + 1);
                const num = Number(value);
                return [key, Number.isNaN(num) ? value.startsWith('"') ? JSON.parse(value) : value : num];
            }));
    }
    // Split an optional platform suffix from a GQL candidate (for example site-PS4).
    function parseBackupCandidate(candidate) {
        const raw = String(candidate || '');
        let playerType = raw;
        let platform = raw === 'autoplay' ? 'android' : 'web';
        const dash = raw.lastIndexOf('-');
        if (dash > 0) {
            const suffix = raw.slice(dash + 1).toLowerCase();
            if (['ps4', 'ps5', 'android', 'ios', 'web'].includes(suffix)) {
                platform = suffix;
                playerType = raw.slice(0, dash);
            }
        }
        return { playerType, platform, hasPlatformSuffix: playerType !== raw };
    }
    // Request a playback access token from Twitch GQL using the given player type
    function getAccessToken(channelName, playerType, timeout) {
        const candidate = parseBackupCandidate(playerType);
        const body = {
            operationName: 'PlaybackAccessToken',
            variables: {
                isLive: true,
                login: channelName,
                isVod: false,
                vodID: "",
                playerType: candidate.playerType,
                platform: candidate.platform
            },
            extensions: {
                persistedQuery: {
                    version:1,
                    sha256Hash:"ed230aa1e33e07eebb8928504583da78a5173989fadfb1ac94be06a04f3cdbe9"
                }
            }
        };
        return gqlRequest(body, timeout);
    }
    // Send a GQL request to Twitch via the main thread (workers can't make credentialed requests)
    function gqlRequest(body, timeout) {
        if (!GQLDeviceID) {
            GQLDeviceID = '';
            const dcharacters = 'abcdefghijklmnopqrstuvwxyz0123456789';
            const dcharactersLength = dcharacters.length;
            for (let i = 0; i < 32; i++) {
                GQLDeviceID += dcharacters.charAt(Math.floor(Math.random() * dcharactersLength));
            }
        }
        let headers = {
            'Client-ID': ClientID,
            'X-Device-Id': GQLDeviceID,
            'Authorization': AuthorizationHeader,
            ...(ClientIntegrityHeader && {'Client-Integrity': ClientIntegrityHeader}),
            ...(ClientVersion && {'Client-Version': ClientVersion}),
            ...(ClientSession && {'Client-Session-Id': ClientSession})
        };
        return new Promise((resolve, reject) => {
            const requestId = Math.random().toString(36).substring(2, 15);
            const fetchRequest = {
                id: requestId,
                timeout,
                url: 'https://gql.twitch.tv/gql',
                options: {
                    method: 'POST',
                    body: JSON.stringify(body),
                    headers
                }
            };
            const timeoutId = setTimeout(() => {
                if (pendingFetchRequests.has(requestId)) {
                    pendingFetchRequests.delete(requestId);
                    reject(new Error('FetchRequest timed out'));
                }
            }, timeout ?? 15000);
            pendingFetchRequests.set(requestId, {
                resolve,
                reject,
                timeoutId
            });
            postMessage({
                key: 'FetchRequest',
                value: fetchRequest
            });
        });
    }
    let playerForMonitoringBuffering = null;
    let driftCatchUpInterval = null;
    let driftCatchUpTimeout = null;
    let driftCorrectionStop = null;
    function stopDriftCorrection() {
        if (driftCorrectionStop) driftCorrectionStop();
    }
    function startDriftCorrection(videoElement) {
        stopDriftCorrection();
        if (DriftCorrectionRate <= 1) return;
        const previousRate = videoElement.playbackRate;
        driftCorrectionStop = () => {
            try {
                if (videoElement.playbackRate === DriftCorrectionRate) videoElement.playbackRate = previousRate;
            } finally {
                clearInterval(driftCatchUpInterval);
                clearTimeout(driftCatchUpTimeout);
                driftCatchUpInterval = null;
                driftCatchUpTimeout = null;
                driftCorrectionStop = null;
            }
        };
        videoElement.playbackRate = DriftCorrectionRate;
        console.log('[AD DEBUG] Drift correction: catching up at ' + DriftCorrectionRate + 'x');
        driftCatchUpInterval = setInterval(() => {
            try {
                const vid = getPlayerVideoElement();
                if (vid !== videoElement || videoElement.playbackRate !== DriftCorrectionRate) {
                    stopDriftCorrection();
                    return;
                }
                if (vid && vid.buffered.length > 0) {
                    if (vid.buffered.end(vid.buffered.length - 1) - vid.currentTime <= 1) {
                        console.log('[AD DEBUG] Drift correction complete — resumed normal playback speed');
                        stopDriftCorrection();
                    }
                }
            } catch { stopDriftCorrection(); }
        }, 500);
        driftCatchUpTimeout = setTimeout(() => {
            stopDriftCorrection();
        }, 30000);
    }
    const playerBufferState = {
        channelName: null,
        hasStreamStarted: false,
        position: 0,
        positionBaselineStale: false,
        bufferedPosition: 0,
        bufferDuration: 0,
        numSame: 0,
        fixAttempts: 0,
        lastFixTime: 0,
        isLive: true,
        lastBackupSwitchAt: 0,
        lastWorkerPollAt: 0,
        lastReloadAt: 0,
        activeBackupPlayerType: null,
        recoveryFailedAt: 0,
        failedRecoveryRetries: 0,
        recoveryReloadUsed: false,
        userPauseIntent: false,
        pauseIntentVideo: null,
        pauseIntentSource: null,
        pauseIntentAt: 0,
        pauseInputVideo: null,
        pauseInputAt: 0,
        pauseInputHooked: false,
        loggedPauseIntent: false,
        weJustPaused: 0,
        inAdBreak: false,
        vaftEverUnmuted: false,
        lastReloadDesc: '',// 'hard|soft, <kind>' of the last reload, for the player error diagnostic
        userMuteIntent: false,// set when the player <video> is muted within 1.5s of input aimed at the player (the user's own mute)
        lastUserInputAt: 0,
        lastOwnMuteAt: 0,// vaft's own mute/unmute around a reload, so trackUserMuteIntent does not take it for the user's
        adPlaybackWatch: null,
        gapJumpLastPosition: -1,
        gapJumpStuckTicks: 0
    };
    function updatePlayerPauseIntent(current) {
        const video = current?.player?.getHTMLVideoElement?.();
        if (!video) return;
        const clearIntent = reason => {
            if (playerBufferState.userPauseIntent) recordTASDiagnostic({ event: 'pause-intent-cleared', reason });
            playerBufferState.userPauseIntent = false;
            playerBufferState.pauseIntentVideo = null;
            playerBufferState.pauseIntentSource = null;
            playerBufferState.loggedPauseIntent = false;
        };
        if (!playerBufferState.pauseInputHooked) {
            playerBufferState.pauseInputHooked = true;
            const noteInput = event => {
                if (!event.isTrusted) return;
                const target = event.composedPath?.()[0] || event.target;
                if (event.composedPath?.().some(node => node.id === 'tas-controls')) return;
                if (event.type === 'keydown') {
                    if (event.repeat || event.altKey || event.ctrlKey || event.metaKey || target?.isContentEditable
                        || /^(INPUT|TEXTAREA|SELECT)$/.test(target?.tagName)
                        || !['Space', 'KeyK', 'MediaPause', 'MediaPlayPause'].includes(event.code)) return;
                } else if (event.button !== 0) return;
                else if (target?.tagName !== 'VIDEO'
                    && !target?.closest?.('[data-a-target="player-play-pause-button"], [data-test-selector="player-play-pause-button"]')) return;
                playerBufferState.pauseInputVideo = getPlayerAndState()?.player?.getHTMLVideoElement?.();
                playerBufferState.pauseInputAt = Date.now();
            };
            document.addEventListener('pointerdown', noteInput, true);
            document.addEventListener('keydown', noteInput, true);
        }
        const ownsIntent = !!playerBufferState.pauseIntentVideo;
        const playerPlaying = !current.player.isPaused() && !current.player.core?.paused;
        if (ownsIntent && playerBufferState.pauseIntentVideo !== video) {
            if (playerBufferState.pauseIntentSource !== 'input' || (!video.paused && playerPlaying)) clearIntent('video-replaced');
        } else if (ownsIntent && playerBufferState.pauseIntentSource === 'inferred' && playerPlaying
            && Date.now() - playerBufferState.pauseIntentAt >= 350) {
            clearIntent('player-playing');
        }
        if (video.__tasIntentHooked) return;
        video.__tasIntentHooked = true;
        const activeVideo = () => getPlayerAndState()?.player?.getHTMLVideoElement?.() === video;
        video.addEventListener('pause', () => {
            if (!activeVideo() || isDocumentHidden()) return;
            const recentInput = (playerBufferState.pauseInputAt > 0
                && Date.now() - playerBufferState.pauseInputAt <= 1500)
                || (playerBufferState.userPauseIntent && playerBufferState.pauseIntentVideo === video && playerBufferState.pauseIntentSource === 'input');
            if (!recentInput && playerBufferState.weJustPaused && Date.now() - playerBufferState.weJustPaused <= 2000) return;
            playerBufferState.pauseInputVideo = null;
            playerBufferState.pauseInputAt = 0;
            playerBufferState.userPauseIntent = true;
            playerBufferState.pauseIntentVideo = video;
            playerBufferState.pauseIntentAt = Date.now();
            playerBufferState.pauseIntentSource = recentInput ? 'input' : 'inferred';
            recordTASDiagnostic({ event: 'pause-intent', source: playerBufferState.pauseIntentSource });
            // Native media events alone cannot identify a user action. Give Twitch time
            // to update its logical pause state before reconciling an inferred pause.
            setTimeout(() => updatePlayerPauseIntent(getPlayerAndState()), 350);
        });
        video.addEventListener('play', () => {
            if (activeVideo()) clearIntent('play');
        });
    }
    // Player error recovery, ported from Helli24/TwitchAdSolutions v68.12.0. A vaft reload (for example the
    // codec swap at ad start on a 1440p HEVC stream) can fail inside the player: Twitch then shows its error
    // overlay (Error #4000, "No playable format") and the player stays dead, because a player that stopped with
    // an error counts as paused and nothing acts on a paused player.
    // When Twitch's error overlay (#1000/#2000/#3000/#4000) has been up for 2s and vaft itself reloaded the
    // player in the last 60s or is blocking an ad break, replace the player once (hard reload, new access
    // token). Limits: 15s between attempts, two per 10 minutes, then one "giving up" line per 10 minutes.
    // Errors that have nothing to do with vaft are logged but left alone.
    // Opt-out: twitchAdSolutions_errorRecovery=false.
    const PlayerErrorPattern = /(?:Error|Fehler)\s*#([1-4]000)\b/;
    const playerErrorState = {
        enabled: true,
        firstSeenAt: 0,
        logged: false,
        recoveries: [],// timestamps of the recovery reloads of the last 10 minutes
        gaveUpAt: 0
    };
    function findPlayerErrorCode() {
        const root = document.querySelector('[data-a-target="video-player"]') || document.querySelector('.video-player');
        const match = root ? PlayerErrorPattern.exec(root.textContent || '') : null;
        return match ? match[1] : null;
    }
    // Decision only (no side effects besides its own bookkeeping): null, or { reload, log }
    function planPlayerErrorRecovery(code, now, errorVisibleMs, sinceVaftReloadMs, inAdBreak) {
        if (!playerErrorState.enabled || !code) return null;
        if (!(sinceVaftReloadMs <= 60000) && !inAdBreak) return null;
        if (errorVisibleMs < 2000) return null;
        const recoveries = playerErrorState.recoveries;
        while (recoveries.length > 0 && now - recoveries[0] > 600000) {
            recoveries.shift();
        }
        if (recoveries.length > 0 && now - recoveries[recoveries.length - 1] < 15000) return null;
        if (recoveries.length >= 2) {
            if (now - playerErrorState.gaveUpAt < 600000) return null;
            playerErrorState.gaveUpAt = now;
            return { reload: false, log: '[AD DEBUG] Player error #' + code + ' is still there after 2 recovery reloads in 10 minutes — giving up for now. Refresh the tab (F5) and report this log' };
        }
        recoveries.push(now);
        return { reload: true, log: '[AD DEBUG] Player error #' + code + ' after a vaft reload or during an ad break — replacing the player (' + recoveries.length + '/2 in 10 minutes). Opt-out: twitchAdSolutions_errorRecovery=false' };
    }
    function checkPlayerErrorRecovery() {
        try {
            const code = findPlayerErrorCode();
            if (!code) {
                playerErrorState.firstSeenAt = 0;
                playerErrorState.logged = false;
                return;
            }
            const now = Date.now();
            if (!playerErrorState.firstSeenAt) playerErrorState.firstSeenAt = now;
            const sinceReloadMs = playerBufferState.lastReloadAt ? now - playerBufferState.lastReloadAt : Infinity;
            if (!playerErrorState.logged) {
                playerErrorState.logged = true;
                console.log('[AD DEBUG] Player error #' + code + ' shown — last vaft reload: ' +
                    (playerBufferState.lastReloadAt ? (sinceReloadMs / 1000).toFixed(1) + 's ago (' + (playerBufferState.lastReloadDesc || 'unknown') + ')' : 'none') +
                    ', ad break: ' + (playerBufferState.inAdBreak ? 'yes' : 'no'));
            }
            const plan = planPlayerErrorRecovery(code, now, now - playerErrorState.firstSeenAt, sinceReloadMs, playerBufferState.inAdBreak === true);
            if (plan) {
                console.log(plan.log);
                if (plan.reload) {
                    doTwitchPlayerTask(false, true, 'error-recovery');
                }
            }
        } catch (err) {
            console.log('[AD DEBUG] Player error check failed: ' + err.message);
        }
    }
    // Background freeze watchdog. A hidden tab can freeze (playhead stops, nothing recovers) because the buffer
    // monitor polls 3x slower there and browser timers are clamped. A tiny Worker timer is not throttled like page
    // timers, so it ticks every 2s; when the tab is hidden and the playhead of a live, unpaused player has not
    // moved for N seconds, request one hard player reload (kind 'background-freeze', fresh token).
    // Skipped: visible tab, PiP, ad breaks (ad stall logic owns those), user pause intent, an active recovery.
    // Limits: 60s between reloads, three per 10 minutes. Setting: twitchAdSolutions_backgroundFreezeSeconds
    // (default 15, 0 disables).
    const backgroundFreezeState = { thresholdMs: 15000, video: null, lastTime: -1, frozenSince: 0, reloads: [] };
    function checkBackgroundFreeze() {
        try {
            const w = backgroundFreezeState;
            const reset = () => { w.frozenSince = 0; w.video = null; };
            if (!isDocumentHidden() || document.pictureInPictureElement || playerBufferState.inAdBreak) { reset(); return; }
            const current = getPlayerAndState();
            const video = current?.player?.getHTMLVideoElement?.();
            if (!video || video.ended || current.state?.props?.content?.type !== 'live'
                || playerBufferState.userPauseIntent || current.player.isPaused()) { reset(); return; }
            const now = Date.now();
            if (video !== w.video || Math.abs(video.currentTime - w.lastTime) > 0.05) {
                w.video = video;
                w.lastTime = video.currentTime;
                w.frozenSince = now;
                return;
            }
            if (now - w.frozenSince < w.thresholdMs || doTwitchPlayerTask.recovery) return;
            const reloads = w.reloads;
            while (reloads.length > 0 && now - reloads[0] > 600000) reloads.shift();
            if (reloads.length >= 3 || (reloads.length > 0 && now - reloads[reloads.length - 1] < 60000)) return;
            reloads.push(now);
            w.frozenSince = now;
            console.log('[AD DEBUG] Hidden tab: playhead frozen for ' + Math.round(w.thresholdMs / 1000) + 's — replacing the player (' + reloads.length + '/3 in 10 minutes). Disable: twitchAdSolutions_backgroundFreezeSeconds=0');
            doTwitchPlayerTask(false, true, 'background-freeze');
        } catch (err) {
            console.log('[AD DEBUG] Background freeze check failed: ' + err.message);
        }
    }
    function startBackgroundFreezeWatchdog() {
        try {
            const seconds = parseFloat(localStorage.getItem('twitchAdSolutions_backgroundFreezeSeconds'));
            if (Number.isFinite(seconds)) {
                backgroundFreezeState.thresholdMs = seconds <= 0 ? 0 : Math.max(5, seconds) * 1000;
                if (seconds <= 0) console.log('[AD DEBUG] Background freeze watchdog disabled via localStorage');
            }
        } catch {}
        const tick = () => {
            // A hidden page may delay its own recovery timer for a minute.
            if (isDocumentHidden()) {
                const recovery = doTwitchPlayerTask.recovery;
                if (recovery) recovery.poll();
                else if (playerBufferState.recoveryFailedAt) monitorPlayerBuffering();
            }
            if (backgroundFreezeState.thresholdMs > 0) checkBackgroundFreeze();
        };
        try {
            const url = URL.createObjectURL(new Blob(['setInterval(function(){postMessage(0)},2000)'], { type: 'text/javascript' }));
            const ticker = new (unhookedWorker || window.Worker)(url);
            URL.revokeObjectURL(url);
            ticker.onmessage = tick;
            ticker.onerror = () => { try { ticker.terminate(); } catch {} setInterval(tick, 2000); };
        } catch {
            setInterval(tick, 2000);
        }
    }
    function isDocumentHidden() {
        if (typeof document === 'undefined') return false;
        try {
            const prototype = typeof Document === 'undefined' ? null : Document.prototype;
            const hiddenGetter = prototype && Object.getOwnPropertyDescriptor(prototype, 'hidden')?.get;
            if (hiddenGetter) return hiddenGetter.call(document) === true;
            const webkitHiddenGetter = prototype && Object.getOwnPropertyDescriptor(prototype, 'webkitHidden')?.get;
            if (webkitHiddenGetter) return webkitHiddenGetter.call(document) === true;
        } catch {}
        return document.hidden === true || document.webkitHidden === true;
    }
    // Poll the player state to detect and fix buffering caused by ad stream switching
    function isOfflineNow() {
        try {
            if (DisableOfflineGuard || typeof navigator === 'undefined' || navigator.onLine !== false) { return false; }
            // navigator.onLine can be false during VPN handovers. Confirm it against worker playlist
            // polling, which continues to arrive while the connection is usable.
            const lastPoll = playerBufferState.lastWorkerPollAt || 0;
            return !lastPoll || (Date.now() - lastPoll) > 6000;
        } catch { return false; }
    }
    let loggedOfflineSkipAt = 0;
    function logOfflineSkip(what) {
        const now = Date.now();
        if (now - loggedOfflineSkipAt < 30000) { return; }
        loggedOfflineSkipAt = now;
        console.log('[AD DEBUG] Offline — skipping ' + what + '; retry remains available when the connection returns');
    }
    function monitorPlayerBuffering() {
        clearTimeout(monitorPlayerBuffering.timeoutId);
        let rescheduleDelay = PlayerBufferingDelay;
        // Start of the first buffered range beginning ahead of `position` (a hole the playhead
        // cannot cross on its own), or null. Nested so it travels with this function.
        function findBufferedGapAhead(video, position) {
            for (let i = 0; i < video.buffered.length; i++) {
                const start = video.buffered.start(i);
                if (start > position + 0.25) return start;
            }
            return null;
        }
        try {
        // Fresh player lookup every tick (avoids stale ref when Twitch restarts its own player)
        playerForMonitoringBuffering = null;
        {
            const playerAndState = getPlayerAndState();
            if (playerAndState && playerAndState.player && playerAndState.state) {
                playerForMonitoringBuffering = {
                    player: playerAndState.player,
                    state: playerAndState.state
                };
                updatePlayerPauseIntent(playerAndState);
                checkPlayerErrorRecovery();
            }
        }
        if (playerForMonitoringBuffering) {
            try {
                const player = playerForMonitoringBuffering.player;
                const state = playerForMonitoringBuffering.state;
                if (!player.core) {
                    playerForMonitoringBuffering = null;
                } else if (state.props?.content?.type === 'live' && !player.isPaused() && !player.getHTMLVideoElement()?.ended && (player.getHTMLVideoElement()?.readyState ?? 0) >= 1 && playerBufferState.lastFixTime <= Date.now() - PlayerBufferingMinRepeatDelay && !isActivelyStrippingAds && !playerBufferState.inAdBreak && (!playerBufferState.lastReloadAt || Date.now() - playerBufferState.lastReloadAt >= 15000) && (!playerBufferState.lastBackupSwitchAt || Date.now() - playerBufferState.lastBackupSwitchAt >= 10000)) {
                    const m3u8Url = player.core?.state?.path;
                    if (m3u8Url) {
                      const lastSlash = m3u8Url.lastIndexOf('/');
                      const queryStart = m3u8Url.indexOf('?', lastSlash);
                      const fileName = m3u8Url.substring(lastSlash + 1, queryStart !== -1 ? queryStart : undefined);
                      if (fileName?.endsWith('.m3u8')) {
                          const channelName = fileName.slice(0, -5);
                          if (playerBufferState.channelName != channelName) {
                              playerBufferState.channelName = channelName;
                              playerBufferState.hasStreamStarted = false;
                              playerBufferState.numSame = 0;
                              playerBufferState.fixAttempts = 0;
                              playerBufferState.recoveryReloadUsed = false;
                              playerBufferState.userPauseIntent = false;
                              playerBufferState.loggedPauseIntent = false;
                          }
                      }
                    }
                    if (player.getState() === 'Playing') {
                        playerBufferState.hasStreamStarted = true;
                    }
                    const position = player.core?.state?.position;
                    const bufferedPosition = player.core?.state?.bufferedPosition;
                    const bufferDuration = player.getBufferDuration();
                    // video.currentTime is the source of truth for actual playback progress —
                    // player.core.state.position updates in batches on reload-heavy channels
                    // (see PR #183 commit msg), so it can appear frozen for ~12s even while
                    // the video element is advancing smoothly. Used in the stall trigger below
                    // alongside state.position so a real stall (BOTH frozen) is required to
                    // fire, not just a batch-update lull in state.position.
                    const videoEl = player.getHTMLVideoElement?.();
                    const videoCurrentTime = videoEl?.currentTime;
                    if (position !== undefined && bufferedPosition !== undefined) {
                        // NOTE: This could be improved. It currently lets the player fully eat the full buffer before it triggers pause/play
                        // Skip the buffer-stall check entirely while the <video> element isn't actively
                        // trying to play. Two states this catches:
                        //   readyState < 2 (HAVE_CURRENT_DATA) — MSE init / seek in flight / fresh post-
                        //     reload load. currentTime and state.position are both genuinely 0 here, but
                        //     it's an initialization state, not a stall — escalating would loop reloads.
                        //   videoEl.paused === true — the outer block already gates on
                        //     player.isPaused()===false, but the IVS player wrapper and the underlying
                        //     <video>.paused can disagree briefly during reload teardown / autoplay-policy
                        //     mute toggles. When <video>.paused is true the player isn't trying to play
                        //     so "stalled" is the wrong word.
                        // Hold counters (don't increment, don't reset): a real stall sequence interrupted
                        // by a brief init dip resumes counting on the next active poll.
                        const playerNotActivelyPlaying = videoEl && (videoEl.readyState < 2 || videoEl.paused);
                        // FFZ's audio compressor wraps player.load() and creates a fresh <video>
                        // element on every load (src/sites/shared/player.jsx replaceVideoElement).
                        // Twitch's playback-monitor then snaps the new element to "buffered region
                        // 0.04xxx" while the buffer rebuilds. During that brief ramp-up window,
                        // currentTime plateaus and state.position is also at its post-reload reset
                        // — exactly the positionFrozen pattern. Detect the swap by element identity
                        // and treat it like a fresh reload (clear counters, set the recovery flag
                        // so the next active poll grants grace).
                        if (videoEl && playerBufferState.videoElement && playerBufferState.videoElement !== videoEl) {
                            playerBufferState.numSame = 0;
                            playerBufferState.fixAttempts = 0;
                            playerBufferState.recoveryReloadUsed = false;
                        }
                        playerBufferState.videoElement = videoEl;
                        // Stall trigger: position-frozen check now requires BOTH state.position
                        // AND video.currentTime unchanged. If currentTime is advancing the player
                        // is playing fine and we should not "fix" anything — the false-fires
                        // were causing user-visible 8s-cadence abrupts on low-latency / post-
                        // quality-change states.
                        const positionFrozen = (playerBufferState.position == position) &&
                            (playerBufferState.videoCurrentTime === undefined || playerBufferState.videoCurrentTime === videoCurrentTime);
                        if (playerNotActivelyPlaying) {
                            // Skip — neither increment nor reset, just hold state.
                        } else if (playerBufferState.hasStreamStarted &&
                            (!PlayerBufferingPrerollCheckEnabled || position > PlayerBufferingPrerollCheckOffset) &&
                            // Tighten to AND: a real stall is BOTH frozen position AND a draining buffer.
                            // Field reports on Firefox at live edge showed the OR form firing during normal
                            // thin-buffer breathing (~1-2s buffered, currentTime briefly idle waiting on a
                            // segment fetch) — pause/play would then knock the player back to readyState=1
                            // and currentTime=0, snowballing into a self-reinforcing reload cascade. With
                            // AND, real stalls (frozen + buffer drained below DangerZone) still fire on the
                            // same poll cadence; healthy thin-buffer feeds no longer trip it.
                            (positionFrozen && bufferDuration < PlayerBufferingDangerZone)  &&
                            playerBufferState.bufferedPosition == bufferedPosition &&
                            playerBufferState.bufferDuration >= bufferDuration &&
                            (position != 0 || bufferedPosition != 0 || bufferDuration != 0)
                        ) {
                            playerBufferState.numSame++;
                            if (playerBufferState.numSame == PlayerBufferingSameStateCount) {
                                playerBufferState.fixAttempts++;
                                // Cap: at most ONE reload per recovery window. After reloading once,
                                // stay on pause/play until playback recovers. Prevents reload cascades.
                                const wouldEscalate = playerBufferState.fixAttempts >= 3;
                                const offlineReloadDeferred = wouldEscalate && isOfflineNow();
                                const escalateToReload = wouldEscalate && (DisableReloadCap || !playerBufferState.recoveryReloadUsed) && !offlineReloadDeferred;
                                if (offlineReloadDeferred) logOfflineSkip('buffer recovery reload');
                                const reloadCapNote = offlineReloadDeferred ? ' (offline; reload deferred)' : (wouldEscalate && !escalateToReload ? ' (reload cap reached, pause/play only — set twitchAdSolutions_disableReloadCap=true to bypass)' : (escalateToReload ? ' (escalating to reload)' : ''));
                                console.log('Attempt to fix buffering position:' + playerBufferState.position + ' bufferedPosition:' + playerBufferState.bufferedPosition + ' bufferDuration:' + playerBufferState.bufferDuration + reloadCapNote);
                                // Seek past buffer gap instead of stalling + drift to recover
                                const video = player.getHTMLVideoElement?.();
                                if (video && video.buffered.length > 1) {
                                    for (let bi = 0; bi < video.buffered.length; bi++) {
                                        if (video.buffered.start(bi) > video.currentTime + 0.5) {
                                            console.log('[AD DEBUG] Seeking past ' + (video.buffered.start(bi) - video.currentTime).toFixed(1) + 's buffer gap');
                                            video.currentTime = video.buffered.start(bi);
                                            startDriftCorrection(video);
                                            break;
                                        }
                                    }
                                }
                                if (video) {
                                    console.log('[AD DEBUG] Video state: readyState=' + video.readyState + ' networkState=' + video.networkState + ' buffered=' + (video.buffered.length > 0 ? video.buffered.end(video.buffered.length - 1).toFixed(1) : 0) + ' currentTime=' + video.currentTime.toFixed(1) + ' paused=' + video.paused);
                                }
                                const isPausePlay = escalateToReload ? false : !PlayerBufferingDoPlayerReload;
                                const isReload = escalateToReload ? true : PlayerBufferingDoPlayerReload;
                                doTwitchPlayerTask(isPausePlay, isReload);
                                playerBufferState.lastFixTime = Date.now();
                                playerBufferState.numSame = 0;
                                if (escalateToReload) {
                                    playerBufferState.fixAttempts = 0;
                                    playerBufferState.recoveryReloadUsed = true;
                                }
                            }
                        } else {
                            playerBufferState.numSame = 0;
                            playerBufferState.fixAttempts = 0;
                            playerBufferState.recoveryReloadUsed = false;
                        }
                        // Detect position jump (native gap recovery) — drift to catch up.
                        // Skip during ad breaks and 10s after: backup stream switching causes buffer gaps that trigger false jumps.
                        // Rate-limit to once per 30s: field-observed on warn that Twitch's player.core.state.position
                        // jumps ~60s every ~12s on reload-heavy channels (likely batch updates from m3u8 manifest
                        // refreshes / program-date-time sync points, not real drift). Our 1.1x videoElement.playbackRate
                        // doesn't affect state.position anyway, so re-firing every 12s is useless log spam — the catch-up
                        // operates on currentTime which is already at live edge. Rate-limit collapses the spam to a
                        // single drift attempt per 30s window, leaving real-drift paths (buffer-gap seek, post-reload)
                        // unaffected since they call startDriftCorrection() directly without going through this detector.
                        if (isDocumentHidden()) {
                            playerBufferState.positionBaselineStale = true;
                        } else if (playerBufferState.positionBaselineStale) {
                            // Ignore the first visible tick so the hidden interval cannot look like drift.
                            playerBufferState.positionBaselineStale = false;
                        } else if (playerBufferState.position > 0 && position - playerBufferState.position > 5 && !playerBufferState.inAdBreak && (!playerBufferState.lastBackupSwitchAt || Date.now() - playerBufferState.lastBackupSwitchAt >= 10000) && (!playerBufferState.lastDriftStartedAt || Date.now() - playerBufferState.lastDriftStartedAt >= 30000)) {
                            console.log('[AD DEBUG] Position jumped ' + (position - playerBufferState.position).toFixed(1) + 's — starting drift correction');
                            startDriftCorrection(player.getHTMLVideoElement?.());
                            playerBufferState.lastDriftStartedAt = Date.now();
                        }
                        playerBufferState.position = position;
                        playerBufferState.videoCurrentTime = videoCurrentTime;
                        playerBufferState.bufferedPosition = bufferedPosition;
                        playerBufferState.bufferDuration = bufferDuration;
                    } else {
                        playerBufferState.numSame = 0;
                    }
                }
            } catch (err) {
                console.error('error when monitoring player for buffering: ' + err);
                playerForMonitoringBuffering = null;
            }
        }
        // CSAI swaps can leave a buffered hole. Seek only after playback stops advancing.
        if (playerBufferState.inAdBreak && !isActivelyStrippingAds && !playerBufferState.userPauseIntent
            && playerForMonitoringBuffering?.state?.props?.content?.type === 'live') {
            const video = playerForMonitoringBuffering.player.getHTMLVideoElement?.();
            const position = video ? video.currentTime : 0;
            const lastPosition = playerBufferState.gapJumpLastPosition;
            if (!video || video.paused || video.ended || lastPosition < 0 || position > lastPosition + 0.2 || position < lastPosition) {
                playerBufferState.gapJumpStuckTicks = 0;
            } else {
                playerBufferState.gapJumpStuckTicks++;
            }
            playerBufferState.gapJumpLastPosition = video && !video.paused && !video.ended ? position : -1;
            // Two frozen intervals (~1.2s at the visible 600ms cadence). Three (~1.8-2.4s) raced the
            // frozen-backup check below, whose 3s hard reload sometimes won — a long freeze plus a
            // player restart for a hole a seek clears instantly. Mirrors GosuDRM/TTV-AB 26.0.2
            // ("skip a gap ... after about a second of frozen video during an ad break").
            if (video && !video.paused && !video.ended && playerBufferState.gapJumpStuckTicks >= 2 && video.readyState < 3 && video.buffered.length > 1) {
                const gapStart = findBufferedGapAhead(video, position);
                if (gapStart !== null) {
                    console.log('[AD DEBUG] In-ad buffer-gap seek: ' + position.toFixed(1) + 's to ' + gapStart.toFixed(1) + 's');
                    video.currentTime = gapStart + 0.05;
                    playerBufferState.gapJumpStuckTicks = 0;
                    playerBufferState.gapJumpLastPosition = -1;
                }
            }
        } else {
            playerBufferState.gapJumpStuckTicks = 0;
            playerBufferState.gapJumpLastPosition = -1;
        }
        // Post-break video-wedge recovery (mirrors GosuDRM/TTV-AB _checkPostBreakWedge, v12.0.0):
        // the "frozen video with running audio after an ad break" case (often after switching tabs and
        // coming back). The playhead keeps ADVANCING (audio clock alive) but the decoder stops emitting
        // frames — so a currentTime-based freeze check is structurally blind to it. Detect it directly by
        // decoded-frame count: arm a watch on the ad→no-ad edge, then flag ticks where currentTime advanced
        // but getVideoPlaybackQuality().totalVideoFrames did not. Escalate pause/play, then hard reload.
        // twitchAdSolutions_disablePostBreakWedge=true to disable.
        {
            const wedgeInAd = !!playerBufferState.inAdBreak;
            // Arm on the break-end edge (was in ad, now not) — start a bounded ~40-tick watch window.
            if (playerBufferState.wedgePrevInAdBreak && !wedgeInAd) {
                playerBufferState.wedgeEvalsRemaining = 40;
                playerBufferState.wedgeLastTime = -1;
                playerBufferState.wedgeLastFrames = -1;
                playerBufferState.wedgeEvidence = 0;
                playerBufferState.wedgeHealthy = 0;
                playerBufferState.wedgeActions = 0;
            }
            playerBufferState.wedgePrevInAdBreak = wedgeInAd;
            const wedgeHidden = isDocumentHidden() && !document.pictureInPictureElement;
            if (wedgeHidden) {
                // Hidden background playback may stop decoding frames while audio advances.
                // Reset the baseline so returning to the tab does not create false evidence.
                playerBufferState.wedgeLastTime = -1;
                playerBufferState.wedgeLastFrames = -1;
            } else if (!DisablePostBreakWedge && !wedgeInAd && (playerBufferState.wedgeEvalsRemaining || 0) > 0
                && !playerBufferState.userPauseIntent && playerForMonitoringBuffering
                && playerForMonitoringBuffering.state?.props?.content?.type === 'live') {
                try {
                    const wv = playerForMonitoringBuffering.player?.getHTMLVideoElement?.();
                    // Only evaluable when the element is actively presenting: playing, has a video track,
                    // decoded metadata, and exposes the playback-quality API. Otherwise wait (don't burn budget).
                    if (wv && !wv.ended && !wv.paused && wv.videoWidth > 0 && (wv.readyState ?? 0) >= 2
                        && typeof wv.getVideoPlaybackQuality === 'function') {
                        let totalFrames = -1;
                        try { totalFrames = Number(wv.getVideoPlaybackQuality()?.totalVideoFrames); } catch {}
                        if (Number.isFinite(totalFrames) && totalFrames >= 0) {
                            const t = wv.currentTime || 0;
                            const prevT = playerBufferState.wedgeLastTime;
                            const prevF = playerBufferState.wedgeLastFrames;
                            playerBufferState.wedgeLastTime = t;
                            playerBufferState.wedgeLastFrames = totalFrames;
                            // Need a baseline AND real playhead advance (a frozen playhead is a different case —
                            // here we specifically want time-moving-but-frames-flat).
                            if (prevT >= 0 && prevF >= 0 && t > prevT + 0.3) {
                                playerBufferState.wedgeEvalsRemaining--;
                                const framesDelta = totalFrames - prevF;
                                if (framesDelta < 0) {
                                    // Frame counter went backwards → media element was re-instantiated (a
                                    // reload). Rebaselined above; don't count this boundary as evidence.
                                    playerBufferState.wedgeEvidence = 0;
                                    playerBufferState.wedgeHealthy = 0;
                                } else if (framesDelta >= 5) {
                                    // Decoder healthy — producing frames. Disarm after a few healthy ticks.
                                    playerBufferState.wedgeEvidence = 0;
                                    playerBufferState.wedgeHealthy = (playerBufferState.wedgeHealthy || 0) + 1;
                                    if (playerBufferState.wedgeHealthy >= 3) playerBufferState.wedgeEvalsRemaining = 0;
                                } else if (framesDelta <= 1) {
                                    // Wedge evidence — playhead advanced but ~no new frames.
                                    playerBufferState.wedgeHealthy = 0;
                                    playerBufferState.wedgeEvidence = (playerBufferState.wedgeEvidence || 0) + 1;
                                    if (playerBufferState.wedgeEvidence >= 6 && isOfflineNow()) {
                                        playerBufferState.wedgeEvidence = 0;
                                        logOfflineSkip('post-break wedge recovery');
                                    } else if (playerBufferState.wedgeEvidence >= 6) {
                                        playerBufferState.wedgeEvidence = 0;
                                        playerBufferState.wedgeActions = (playerBufferState.wedgeActions || 0) + 1;
                                        const wedgeReload = playerBufferState.wedgeActions >= 2;// nudge first, reload if it recurs
                                        const recentReload = playerBufferState.lastReloadAt && (Date.now() - playerBufferState.lastReloadAt) < 15000;
                                        console.log('[AD DEBUG] Post-break video wedge — playhead advancing at ' + t.toFixed(1) + 's but only ' + Math.max(0, framesDelta) + ' decoded frame(s) over ' + (t - prevT).toFixed(1) + 's (audio-alive/video-frozen after break) — ' + (wedgeReload ? 'hard reload' : 'pause/play nudge') + ' (mirrors TTV-AB v12.0.0)');
                                        if (wedgeReload) {
                                            playerBufferState.wedgeEvalsRemaining = 0;
                                            if (!recentReload) {
                                                doTwitchPlayerTask(false, true, 'early');
                                            } else {
                                                console.log('[AD DEBUG] Post-break wedge reload SUPPRESSED — a reload fired <15s ago; relying on it');
                                            }
                                        } else {
                                            doTwitchPlayerTask(true, false);
                                        }
                                        playerBufferState.lastFixTime = Date.now();
                                    }
                                } else {
                                    // Ambiguous (2-4 frames): neither clearly healthy nor wedged — reset the
                                    // healthy streak but keep any accumulated evidence (matches TTV-AB).
                                    playerBufferState.wedgeHealthy = 0;
                                }
                            }
                        }
                    }
                } catch {}
            }
        }
        // A backup can stop advancing with one buffered range and no stripped segments.
        {
            const monitored = playerForMonitoringBuffering;
            const video = monitored?.player?.getHTMLVideoElement?.();
            if (!video || monitored.state?.props?.content?.type !== 'live') {
                playerBufferState.adPlaybackWatch = null;
            } else {
                const channelName = getPlaybackChannelName(monitored);
                const now = Date.now();
                let watch = playerBufferState.adPlaybackWatch;
                if (!watch || watch.video !== video || watch.channelName !== channelName) {
                    const sameChannel = !!channelName && watch?.channelName === channelName;
                    const channelHasPlayed = sameChannel && (watch.channelHasPlayed || watch.hasPlayed);
                    const carryPostBreak = sameChannel && ((watch.inAdBreak && !playerBufferState.inAdBreak) || now < watch.postBreakUntil);
                    watch = playerBufferState.adPlaybackWatch = {
                        video, channelName, position: video.currentTime,
                        hasPlayed: !!carryPostBreak && !!channelHasPlayed, channelHasPlayed: !!channelHasPlayed,
                        stalledAt: 0, reloadUsed: !!carryPostBreak && watch.reloadUsed,
                        inAdBreak: sameChannel ? watch.inAdBreak : !!playerBufferState.inAdBreak,
                        postBreakUntil: sameChannel ? watch.postBreakUntil : 0
                    };
                }
                if (watch.inAdBreak && !playerBufferState.inAdBreak) {
                    watch.postBreakUntil = now + 45000;
                    watch.stalledAt = 0;
                    watch.reloadUsed = false;
                    watch.hasPlayed = watch.hasPlayed || watch.channelHasPlayed;
                }
                watch.inAdBreak = !!playerBufferState.inAdBreak;
                const postBreakWatch = !watch.inAdBreak && now < watch.postBreakUntil;
                const recentReload = playerBufferState.lastReloadAt && now - playerBufferState.lastReloadAt < 15000;
                // The 360p autoplay backup is a resolution change inside the running player. When it
                // freezes there it does not recover by itself, so do not wait out the switch grace.
                const autoplayBackup = watch.inAdBreak && playerBufferState.activeBackupPlayerType === 'autoplay';
                const recentSwitch = !autoplayBackup && playerBufferState.lastBackupSwitchAt && now - playerBufferState.lastBackupSwitchAt < 10000;
                const advanced = video.currentTime > watch.position + 0.05;
                const reset = video.seeking || video.currentTime < watch.position;
                if (reset) watch.hasPlayed = false;
                else if (advanced) {
                    watch.hasPlayed = true;
                    watch.channelHasPlayed = true;
                    watch.gapSeekUsed = false;
                    playerBufferState.recoveryFailedAt = 0;
                    if (!recentReload && !doTwitchPlayerTask.recovery) {
                        watch.reloadUsed = false;
                        playerBufferState.failedRecoveryRetries = 0;
                    }
                }
                // Recovery gave up (both attempts timed out) while the break was still running.
                // Nothing else restarts a frozen or script-paused player until the break ends, so
                // retry after 10 seconds without progress, at most twice per frozen run.
                if (playerBufferState.recoveryFailedAt && !advanced && !doTwitchPlayerTask.recovery
                    && now - playerBufferState.recoveryFailedAt >= 10000) {
                    playerBufferState.recoveryFailedAt = 0;
                    if ((playerBufferState.inAdBreak || postBreakWatch) && !video.ended
                        && !playerBufferState.userPauseIntent && !document.pictureInPictureElement
                        && playerBufferState.failedRecoveryRetries < 2) {
                        playerBufferState.failedRecoveryRetries++;
                        const paused = monitored.player.isPaused();
                        console.log('[AD DEBUG] Player still ' + (paused ? 'paused' : 'frozen') + ' 10s after recovery stopped (readyState=' + video.readyState
                            + ') - retry ' + playerBufferState.failedRecoveryRetries + '/2' + (paused ? '' : ' on a fresh stream session'));
                        // Repeating the reload that just timed out twice changes nothing. Have the
                        // worker drop its cached session so this one plays the newly fetched playlist.
                        if (!paused) postTwitchWorkerMessage('DiscardStreamSession');
                        // The recovery paused this player, not the user: allow the resume.
                        if (paused) playerBufferState.weJustPaused = Date.now();
                        watch.reloadUsed = true;
                        watch.stalledAt = 0;
                        doTwitchPlayerTask(false, true, 'early');
                    }
                }
                if (advanced || reset || !watch.hasPlayed || (!playerBufferState.inAdBreak && !postBreakWatch)
                    || video.ended || monitored.player.isPaused()
                    || playerBufferState.userPauseIntent || recentReload || recentSwitch || doTwitchPlayerTask.recovery) {
                    watch.stalledAt = 0;
                } else if (!watch.reloadUsed) {
                    if (!watch.stalledAt) watch.stalledAt = now;
                    else {
                        // Fast recovery only when the current position has no usable buffered future.
                        let bufferedAhead = 0;
                        for (let i = 0; i < video.buffered.length; i++) {
                            if (video.buffered.start(i) <= video.currentTime && video.buffered.end(i) > video.currentTime) {
                                bufferedAhead = video.buffered.end(i) - video.currentTime;
                                break;
                            }
                        }
                        const stallThreshold = video.readyState <= 2 && bufferedAhead <= 0.1 ? 3000 : 8000;
                        // A buffered range just ahead means the freeze is a hole left by a stream
                        // switch, not a dead feed: seek over it instead of restarting the player
                        // (a restart is slow, refetches a token and can start a new ad). Covers
                        // hidden tabs, where the gap check above runs 3x slower, and the post-break
                        // window it does not watch. With no gap ahead, the reload still runs.
                        // One seek per frozen run: if playback is still frozen after it, the
                        // reload follows. The seek itself is not progress (watch.position is set
                        // to the seek target below), so only real playback re-arms it.
                        const gapAhead = video.readyState < 3 && !watch.gapSeekUsed ? findBufferedGapAhead(video, video.currentTime) : null;
                        if (now - watch.stalledAt >= Math.min(stallThreshold, 1500) && gapAhead !== null) {
                            watch.gapSeekUsed = true;
                            console.log('[AD DEBUG] ' + (postBreakWatch ? 'Post-ad' : 'Ad backup') + ' playhead frozen for ' + ((now - watch.stalledAt) / 1000).toFixed(1)
                                + 's at a buffered gap — seeking ' + video.currentTime.toFixed(1) + 's to ' + gapAhead.toFixed(1) + 's instead of reloading');
                            video.currentTime = gapAhead + 0.05;
                            watch.stalledAt = 0;
                        } else if (now - watch.stalledAt >= stallThreshold) {
                            console.log('[AD DEBUG] ' + (postBreakWatch ? 'Post-ad' : 'Ad backup') + ' playhead frozen for ' + ((now - watch.stalledAt) / 1000).toFixed(1)
                                + 's (readyState=' + video.readyState + ', networkState=' + video.networkState
                                + ', bufferedRanges=' + video.buffered.length + ', stripping=' + isActivelyStrippingAds + ') - hard reload');
                            watch.reloadUsed = true;
                            watch.stalledAt = 0;
                            doTwitchPlayerTask(false, true, 'early');
                        }
                    }
                }
                watch.position = video.currentTime;
            }
        }
        // Loading-circle health check: during an ad strip+recovery loop the normal buffer monitor
        // is gated off (isActivelyStrippingAds), so a visibly stalled player would otherwise wait
        // for the worker's poll-based early reload (~10s). This catches the visible stall ~3s after
        // it starts and triggers a reload directly, eliminating most of the loading-circle window.
        if (isActivelyStrippingAds && playerForMonitoringBuffering) {
            try {
                const player = playerForMonitoringBuffering.player;
                const video = player?.getHTMLVideoElement?.();
                if (video && !video.ended && !playerBufferState.userPauseIntent) {
                    // Track whether the player has ever had data — distinguishes a real stall
                    // (had data, lost data) from initial player init (never had data yet).
                    // Without this, fresh page load + preroll causes PR #96 to misfire repeatedly
                    // because readyState=0 is normal during init.
                    if (video.readyState >= 3) {
                        playerBufferState.hasHadData = true;
                    }
                    const isStalled = video.readyState < 3 && (video.paused || video.networkState === 2);
                    const stallReloadCooldown = 15000;
                    const cooldownExpired = !playerBufferState.lastAdStallReloadAt || (Date.now() - playerBufferState.lastAdStallReloadAt) > stallReloadCooldown;
                    // Don't fire loading-circle reload if ANY reload happened recently — readyState=0
                    // is the expected transient state during a reload's MediaSource teardown. Without
                    // this, an early-reload in flight can trigger a redundant loading-circle reload.
                    const recentReload = playerBufferState.lastReloadAt && (Date.now() - playerBufferState.lastReloadAt) < stallReloadCooldown;
                    if (isStalled && cooldownExpired && !recentReload && playerBufferState.hasHadData) {
                        if (!playerBufferState.adStallStartAt) {
                            playerBufferState.adStallStartAt = Date.now();
                        } else if ((Date.now() - playerBufferState.adStallStartAt) > 3000 && isOfflineNow()) {
                            // Keep the original stall start so recovery can run promptly after reconnect.
                            logOfflineSkip('loading-circle reload during the ad break');
                        } else if ((Date.now() - playerBufferState.adStallStartAt) > 3000) {
                            console.log('[AD DEBUG] Loading circle detected during ad break (' + ((Date.now() - playerBufferState.adStallStartAt) / 1000).toFixed(1) + 's stall, readyState=' + video.readyState + ') — early reload');
                            playerBufferState.lastAdStallReloadAt = Date.now();
                            playerBufferState.adStallStartAt = 0;
                            // Hard reload: a stuck media player needs its MediaSource rebuilt, not just an m3u8 refetch.
                            doTwitchPlayerTask(false, true, 'early');
                        }
                    } else if (!isStalled) {
                        playerBufferState.adStallStartAt = 0;
                    }
                }
            } catch {}
        } else if (!isActivelyStrippingAds && playerBufferState.adStallStartAt) {
            playerBufferState.adStallStartAt = 0;
        }
        const isLive = playerForMonitoringBuffering?.state?.props?.content?.type === 'live';
        if (playerBufferState.isLive && !isLive) {
            updateAdblockBanner({
                hasAds: false
            });
        }
        playerBufferState.isLive = isLive;
        // Force immediate tick when tab becomes visible so stalls are caught fast on return
        if (typeof document !== 'undefined' && !monitorPlayerBuffering.visibilityHooked) {
            monitorPlayerBuffering.visibilityHooked = true;
            document.addEventListener('visibilitychange', () => {
                if (!isDocumentHidden()) {
                    clearTimeout(monitorPlayerBuffering.timeoutId);
                    monitorPlayerBuffering.timeoutId = setTimeout(monitorPlayerBuffering, 100);
                }
            });
        }
        // Catch persistent ad-break overlays (e.g. "taking an ad break / stick around")
        // even after hasAds has transitioned to false. updateAdblockBanner only calls
        // hideTwitchAdOverlays during the active ad break; some overlays have their own
        // lifecycle and stay visible afterwards. Running here on every monitor tick
        // (1-3s cadence) keeps them hidden without a dedicated interval.
        try { hideTwitchAdOverlays(); } catch {}
        // Visibility-aware backoff: poll 3x slower when tab is hidden (but NOT during PiP — user is still watching).
        // Exception: don't back off during an active ad break — hidden-tab recovery (backup search → reload) is
        // already slowed by browser timer clamping; the 3x backoff compounds the "stuck loading until refocus"
        // stall some users hit when a break starts on a backgrounded tab (issue #129). Workaround, not a full fix:
        // background media deprioritization is browser-level. Negligible cost — only polls faster while hidden + in-break.
        const shouldThrottle = typeof document !== 'undefined' && isDocumentHidden() && !document.pictureInPictureElement && !playerBufferState.inAdBreak;
        rescheduleDelay = shouldThrottle ? PlayerBufferingDelay * 3 : PlayerBufferingDelay;
        } finally {
            monitorPlayerBuffering.timeoutId = setTimeout(monitorPlayerBuffering, rescheduleDelay);
        }
    }
    // document.querySelector('video') returns the first <video> in the DOM, which since
    // July 2026 can be a separate Twitch ad element beside the player or in chat (#249).
    // Skip anything the guard below has marked, so mute/playbackRate work always lands on
    // the real player instead of being aimed at — or skipped because of — an ad element.
    function armFfzCompressorResume(oldVideo) {
        if (!oldVideo || !oldVideo._ffz_compressor || oldVideo.paused || oldVideo.ended) {
            return false;
        }
        // The whole window is watched, not just the first swap: on a hard reload FFZ's setSrc wrapper
        // replaces the element and then Twitch's new media player instance can replace it again, and
        // autoplay set on the first one would then sit on a detached element. Each newly mounted
        // element is handled once.
        const startedAt = Date.now();
        let lastSeen = oldVideo;
        let restoreAutoplay = null;
        const stop = () => {
            clearInterval(timer);
            restoreAutoplay?.();
        };
        const timer = setInterval(() => {
            try {
                if (Date.now() - startedAt > 3000 || playerBufferState.userPauseIntent) {
                    stop();
                    return;
                }
                const cur = getPlayerVideoElement();
                if (!cur || cur === lastSeen) {
                    return;
                }
                restoreAutoplay?.();
                lastSeen = cur;
                if (!cur.paused || cur.ended) {
                    return;
                }
                const originalAutoplay = cur.autoplay;
                restoreAutoplay = () => {
                    cur.removeEventListener('playing', restoreAutoplay);
                    cur.autoplay = originalAutoplay;
                    restoreAutoplay = null;
                };
                cur.addEventListener('playing', restoreAutoplay, { once: true });
                cur.autoplay = true;
                if (cur.readyState >= 2) {
                    cur.play()?.catch?.(() => {});
                }
                console.log('[AD DEBUG] FFZ audio compressor replaced the player element on reload — set it to resume, as the old one was playing');
            } catch {
                stop();
            }
        }, 100);
        return true;
    }
    function getPlayerVideoElement() {
        const videos = document.getElementsByTagName('video');
        for (let i = 0; i < videos.length; i++) {
            if (!videos[i].dataset.tasAdHidden) { return videos[i]; }
        }
        return null;
    }
    // Hide Twitch's ad break / Turbo promo / stream display ad overlays when we're already blocking ads
    function hideTwitchAdOverlays() {
        // Separate video ads live beside the player and in chat, so they are checked even
        // when the player root has not been cached yet.
        suppressSeparateVideoAds();
        if (!cachedPlayerRootDiv || !cachedPlayerRootDiv.isConnected) return;
        // Hide stream display ad (SDA) wrapper
        const sdaElements = document.querySelectorAll('[data-test-selector="sda-wrapper"]');
        for (let i = 0; i < sdaElements.length; i++) {
            if (!sdaElements[i].dataset.tasHidden) {
                sdaElements[i].dataset.tasHidden = '';
                sdaElements[i].style.setProperty('display', 'none', 'important');
                if (!loggedSdaHide) {
                    loggedSdaHide = true;
                    console.log('[AD DEBUG] Hidden Twitch stream display ad');
                }
            }
        }
    }
    // Separate video-ad guard (mirrors GosuDRM/TTV-AB v12.0.1-12.0.8 — issue #249): since
    // July 2026 Twitch renders standalone <video> ad elements beside the player and in chat
    // — a second "player" with a Play-ad button. They are delivered outside the m3u8, so
    // neither segment stripping nor backup-swapping touches them.
    // Primary match is the Amazon ad-CDN host (on the element or a <source> child). Twitch has
    // since also served these ads from other hosts, identified only by an accessibility label
    // (TTV-AB v24.0.0, GosuDRM/TTV-AB#93). The label match is the weaker signal, so it only
    // applies when the live player is known and is a different element, and never to a blob:
    // (MediaSource) element — the live stream always plays from one.
    // Muted + paused as well as hidden — a display:none <video> still plays audio (TTV-AB v12.0.7).
    function getSeparateVideoAdHost(vid) {
        const sources = [vid.currentSrc, vid.getAttribute('src')];
        const sourceChildren = vid.querySelectorAll('source[src]');
        for (let i = 0; i < sourceChildren.length; i++) {
            sources.push(sourceChildren[i].getAttribute('src'));
        }
        for (let i = 0; i < sources.length; i++) {
            const src = sources[i];
            if (!src || src.startsWith('blob:')) continue;
            try {
                const host = new URL(src, document.location.href).hostname.toLowerCase();
                if (host === 'media-amazon.com' || host.endsWith('.media-amazon.com')) return host;
            } catch {}
        }
        return '';
    }
    function hasSeparateVideoAdLabel(vid) {
        const labelId = vid.getAttribute('aria-labelledby');
        if (labelId && vid.parentElement) {
            const siblings = vid.parentElement.children;
            for (let i = 0; i < siblings.length; i++) {
                if (siblings[i] !== vid && siblings[i].id === labelId && siblings[i].hidden) return true;
            }
        }
        const label = (vid.getAttribute('aria-label') || '').trim().toLowerCase();
        return label === 'video advertisement' || label.startsWith('this advertisement');
    }
    function getSeparateVideoAdReason(vid, primaryVideo) {
        if (!vid || vid === primaryVideo) return '';
        const host = getSeparateVideoAdHost(vid);
        if (host) return host;
        const src = vid.currentSrc || vid.getAttribute('src') || '';
        if (src.startsWith('blob:') || !hasSeparateVideoAdLabel(vid)) return '';
        // Without a known live player, keep suppressing an element already marked as an ad,
        // but do not mark a new one on the label alone.
        if (!primaryVideo) return vid.dataset.tasAdHidden ? 'ad label' : '';
        return 'ad label';
    }
    function suppressSeparateVideoAd(vid, primaryVideo) {
        const reason = getSeparateVideoAdReason(vid, primaryVideo);
        if (reason) {
            // Re-assert every tick rather than marking once: a React re-render can drop the
            // inline style while keeping the element, and a one-shot marker would never re-hide it.
            vid.style.setProperty('display', 'none', 'important');
            try { vid.muted = true; if (!vid.paused) vid.pause(); } catch {}
            if (!vid.dataset.tasAdHidden) {
                // '1', not '': dataset returns the empty string as-is, which is falsy —
                // the dedup, the restore branch and getPlayerVideoElement() would all misread it.
                vid.dataset.tasAdHidden = '1';
                console.log('[AD DEBUG] Hidden separate Twitch video ad (' + reason + ') — issue #249');
            }
        } else if (vid.dataset.tasAdHidden) {
            // Twitch RECYCLES <video> nodes: an element that held an ad can later be handed real
            // content. Without this it would stay display:none + muted forever — invisible content.
            // An element promoted to primary is restored too. Mirrors TTV-AB v12.0.2
            // ("safely restores videos that Twitch reuses").
            delete vid.dataset.tasAdHidden;
            vid.style.removeProperty('display');
            try { vid.muted = false; } catch {}
            console.log('[AD DEBUG] Restored recycled <video> — source is no longer an ad (#249)');
        }
    }
    function suppressSeparateVideoAds() {
        const primaryVideo = playerForMonitoringBuffering?.player?.getHTMLVideoElement?.();
        const allVideos = document.getElementsByTagName('video');
        for (let i = 0; i < allVideos.length; i++) {
            suppressSeparateVideoAd(allVideos[i], primaryVideo);
        }
    }
    // The monitor tick runs every 1-3s, so an ad video could play audibly until the next tick.
    // Media events do not bubble, but a capture-phase listener on document still sees them,
    // which lets the guard act the moment a separate ad starts loading or playing.
    function onMediaEventForSeparateVideoAds(e) {
        const vid = e.target;
        if (!(vid instanceof HTMLVideoElement)) return;
        try { suppressSeparateVideoAd(vid, playerForMonitoringBuffering?.player?.getHTMLVideoElement?.()); } catch {}
    }
    function updateAdblockBanner(data) {
        if (typeof window !== 'undefined' && window.__tasDiagnostics) {
            const current = window.__tasDiagnostics.current;
            if (!!data.hasAds !== current.inAdBreak) recordTASDiagnostic({ event: data.hasAds ? 'ad-start' : 'ad-end' });
            if (data.hasAds && data.activeBackupPlayerType && data.activeBackupPlayerType !== current.backup) {
                recordTASDiagnostic({ event: 'backup-selected', playerType: data.activeBackupPlayerType, quality: data.backupQuality || 'unknown' });
            }
        }
        if (!cachedPlayerRootDiv || !cachedPlayerRootDiv.isConnected) {
            cachedPlayerRootDiv = document.querySelector('.video-player');
        }
        const playerRootDiv = cachedPlayerRootDiv;
        if (playerRootDiv != null) {
            let adBlockDiv = null;
            adBlockDiv = playerRootDiv.querySelector('.tas-adblock-overlay');
            if (adBlockDiv == null) {
                adBlockDiv = document.createElement('div');
                adBlockDiv.className = 'tas-adblock-overlay';
                adBlockDiv.innerHTML = '<div class="player-adblock-notice" style="color: white; background-color: rgba(0, 0, 0, 0.8); position: absolute; top: 0px; left: 0px; padding: 5px;"><p></p></div>';
                adBlockDiv.style.display = 'none';
                adBlockDiv.P = adBlockDiv.querySelector('p');
                playerRootDiv.appendChild(adBlockDiv);
            }
            if (adBlockDiv != null) {
                isActivelyStrippingAds = data.isStrippingAdSegments;
                adBlockDiv.P.textContent = 'Blocking' + (data.isMidroll ? ' midroll' : '') + ' ads' + (data.isStrippingAdSegments ? ' (stripping)' : '') + (data.activeBackupPlayerType ? ' (' + data.activeBackupPlayerType + ')' : '');// + (data.numStrippedAdSegments > 0 ? ` (${data.numStrippedAdSegments})` : '');
                adBlockDiv.style.display = data.hasAds && playerBufferState.isLive ? 'block' : 'none';
            }
            if (data.hasAds) {
                hideTwitchAdOverlays();
            }
        }
    }
    // Traverse React's fiber tree to find Twitch's player and player state instances
    function getPlayerAndState() {
        function findReactNode(root, constraint) {
            if (root.stateNode && constraint(root.stateNode)) {
                return root.stateNode;
            }
            let node = root.child;
            while (node) {
                const result = findReactNode(node, constraint);
                if (result) {
                    return result;
                }
                node = node.sibling;
            }
            return null;
        }
        function findReactRootNode() {
            let reactRootNode = null;
            if (!cachedRootNode) {
                cachedRootNode = document.querySelector('#root');
            }
            const rootNode = cachedRootNode;
            if (rootNode && rootNode._reactRootContainer && rootNode._reactRootContainer._internalRoot && rootNode._reactRootContainer._internalRoot.current) {
                reactRootNode = rootNode._reactRootContainer._internalRoot.current;
            }
            if (reactRootNode == null && rootNode != null) {
                const containerName = Object.keys(rootNode).find(x => x.startsWith('__reactContainer') || x.startsWith('__reactFiber'));
                if (containerName != null) {
                    reactRootNode = rootNode[containerName];
                }
            }
            return reactRootNode;
        }
        const reactRootNode = findReactRootNode();
        if (!reactRootNode) {
            return null;
        }
        // Primary: named property lookup
        let player = findReactNode(reactRootNode, node => node.setPlayerActive && node.props && node.props.mediaPlayerInstance);
        player = player && player.props && player.props.mediaPlayerInstance ? player.props.mediaPlayerInstance : null;
        if (player?.playerInstance) {
            player = player.playerInstance;
        }
        // Fallback: structural match if Twitch obfuscates property names
        if (!player) {
            player = findReactNode(reactRootNode, node => node.getHTMLVideoElement && node.getBufferDuration && node.core?.state);
        }
        // Primary: named property lookup
        const playerState = findReactNode(reactRootNode, node => node.setSrc && node.setInitialPlaybackSettings);
        // Fallback: structural match — setSrc exists but setInitialPlaybackSettings was renamed
        const playerStateFallback = !playerState ? findReactNode(reactRootNode, node => node.setSrc && node.setStreamManagerNode && !node.getHTMLVideoElement) : null;
        // Fallback 2: TTV-AB's approach — videoPlayerInstance with playerMode
        const playerStateFallback2 = !playerState && !playerStateFallback ? findReactNode(reactRootNode, node => node.state?.videoPlayerInstance?.playerMode !== undefined)?.state?.videoPlayerInstance : null;
        const finalPlayerState = playerState || playerStateFallback || playerStateFallback2;
        // Grace period before logging "not found" warnings. The buffer monitor can tick
        // before React has finished mounting the player, leading to a false-positive
        // log that fires once on every page load. Only log if the null state persists
        // for 10+ seconds — by then React is definitely mounted and a persistent null
        // indicates real API drift (Twitch renamed setPlayerActive/setSrc/etc).
        if (!player) {
            if (!getPlayerAndState.firstPlayerNullAt) getPlayerAndState.firstPlayerNullAt = Date.now();
            if (!getPlayerAndState.loggedNoPlayer && (Date.now() - getPlayerAndState.firstPlayerNullAt) > 10000) {
                getPlayerAndState.loggedNoPlayer = true;
                console.log('[AD DEBUG] Player not found for 10s+ — Twitch may have renamed setPlayerActive/mediaPlayerInstance');
            }
        } else {
            getPlayerAndState.firstPlayerNullAt = 0;// reset on successful find
        }
        if (!finalPlayerState) {
            if (!getPlayerAndState.firstStateNullAt) getPlayerAndState.firstStateNullAt = Date.now();
            if (!getPlayerAndState.loggedNoState && (Date.now() - getPlayerAndState.firstStateNullAt) > 10000) {
                getPlayerAndState.loggedNoState = true;
                console.log('[AD DEBUG] Player state not found for 10s+ — Twitch may have renamed setSrc/setInitialPlaybackSettings');
            }
        } else {
            getPlayerAndState.firstStateNullAt = 0;// reset on successful find
        }
        return  {
            player: player,
            state: finalPlayerState
        };
    }
    // Apple touch-device detection. iPadOS 13+ reports navigator.platform 'MacIntel' with a desktop
    // Safari UA — distinguished from a real Mac only by touch support (real Macs report maxTouchPoints 0).
    // iPhone/iPod/older iPadOS report platform directly.
    const isAppleTouchDevice = (function() {
        try {
            const p = navigator.platform || '';
            if (/^(iPhone|iPad|iPod)/.test(p)) return true;
            return p === 'MacIntel' && (navigator.maxTouchPoints || 0) > 1;
        } catch { return false; }
    })();
    // On Apple touch devices a hard reload re-instantiates the media element (setSrc isNewMediaPlayerInstance),
    // which iOS/iPadOS treats as not user-gesture-"blessed" → play() is rejected → black frame + native play
    // icon the user must tap (issue: iPad ad black-screen). Downgrade hard reloads to soft so the existing
    // blessed element is reused and resumes without a tap. Opt-out: twitchAdSolutions_iosSoftReload=false.
    const iosSoftReload = isAppleTouchDevice && (function() {
        try { return localStorage.getItem('twitchAdSolutions_iosSoftReload') !== 'false'; } catch { return true; }
    })();
    function schedulePageRefreshFallback(request, force = false) {
        const enabled = () => {
            if (force) return true;
            try { return localStorage.getItem('twitchAdSolutions_pageRefreshFallback') === 'true'; }
            catch { return false; }
        };
        if (!enabled()) return;
        const route = window.location.href;
        const current = getPlayerAndState();
        const video = current?.player?.getHTMLVideoElement?.();
        if (!video || !Number.isFinite(video.currentTime)) return;
        const position = video.currentTime;
        const eligible = () => {
            const latest = getPlayerAndState();
            return enabled() && window.location.href === route
                && doTwitchPlayerTask.latestRecovery === request && !doTwitchPlayerTask.recovery
                && latest?.state?.props?.content?.type === 'live'
                && latest.player?.getHTMLVideoElement?.() === video && !latest.player.isPaused()
                && !playerBufferState.inAdBreak && !playerBufferState.userPauseIntent && !document.pictureInPictureElement
                && !video.ended && !video.seeking && Number.isFinite(video.currentTime)
                && Math.abs(video.currentTime - position) <= 0.05;
        };
        if (!eligible()) return;
        clearTimeout(doTwitchPlayerTask.pageRefreshTimer);
        doTwitchPlayerTask.pageRefreshTimer = setTimeout(() => {
            doTwitchPlayerTask.pageRefreshTimer = null;
            if (!eligible()) return;
            // Fail closed if the cooldown cannot survive navigation in this tab.
            try {
                const key = 'twitchAdSolutions_lastPageRefreshAt';
                const stored = sessionStorage.getItem(key);
                const last = Number(stored);
                const now = Date.now();
                if (stored !== null && (!Number.isFinite(last) || last <= 0 || now - last < 300000)) return;
                sessionStorage.setItem(key, String(now));
                if (sessionStorage.getItem(key) !== String(now)) return;
            } catch { return; }
            recordTASDiagnostic({ event: 'page-refresh' });
            console.log('[AD DEBUG] Player recovery exhausted; refreshing the page (five-minute cooldown)');
            window.location.reload();
        }, 3000);
    }
    // Pause/play or fully reload the Twitch player, preserving quality/volume settings
    function doTwitchPlayerTask(isPausePlay, isReload, reloadKind) {
        if (isReload || isPausePlay) recordTASDiagnostic({ event: isReload ? 'reload-request' : 'pause-play', reason: reloadKind || 'normal' });
        const active = doTwitchPlayerTask.recovery;
        if (active) {
            if (active.isCurrent()) {
                if (isReload && reloadKind === 'early') active.upgrade();
                return active.promise;
            }
            active.cancel();
        }
        const playerAndState = getPlayerAndState();
        if (!playerAndState) {
            console.log('Could not find react root');
            recordTASDiagnostic({ event: 'recovery-blocked', reason: 'unavailable' });
            return;
        }
        const player = playerAndState.player;
        const playerState = playerAndState.state;
        if (!player) {
            console.log('Could not find player');
            recordTASDiagnostic({ event: 'recovery-blocked', reason: 'unavailable' });
            return;
        }
        if (!playerState) {
            console.log('Could not find player state');
            recordTASDiagnostic({ event: 'recovery-blocked', reason: 'unavailable' });
            return;
        }
        if (playerState.props?.content?.type !== 'live' || playerBufferState.userPauseIntent) {
            recordTASDiagnostic({ event: 'recovery-blocked', reason: playerBufferState.userPauseIntent ? 'user-pause' : 'not-live' });
            return;
        }
        const playerPaused = player.isPaused();
        const wasPaused = playerPaused || player.core?.paused;
        // Paused decoder internals can be the failure requiring a reset, not a user action.
        // 'error-recovery' replaces a player that stopped with Twitch's error overlay, which counts as paused.
        const requiredReset = isReload && !document.pictureInPictureElement
            && (((reloadKind === 'early' || reloadKind === 'background-freeze') && !playerPaused) || reloadKind === 'error-recovery');
        if (wasPaused && !requiredReset) {
            if (playerBufferState.weJustPaused && (Date.now() - playerBufferState.weJustPaused) < 10000) {
                try { player.play()?.catch?.(() => {}); } catch {}
            } else {
                recordTASDiagnostic({ event: 'recovery-blocked', reason: 'paused' });
            }
            return;
        }
        if (!wasPaused) {
            playerBufferState.weJustPaused = 0;
        }
        playerBufferState.lastFixTime = Date.now();
        playerBufferState.numSame = 0;
        if (isPausePlay) {
            player.pause();
            player.play()?.catch?.(() => {});
            playerBufferState.weJustPaused = Date.now();
            return;
        }
        if (isReload && document.pictureInPictureElement) {
            player.pause();
            player.play()?.catch?.(() => {});
            console.log('[AD DEBUG] Downgraded reload to pause/play to preserve PiP');
            return;
        }
        // Playback and live latency cannot prove mixed-source tracks are synchronized.
        if (isReload && reloadKind !== 'early' && reloadKind !== 'error-recovery' && reloadKind !== 'background-freeze') {
            const video = player.getHTMLVideoElement?.();
            if (video && video.readyState >= 3 && !video.paused && !video.ended) {
                let latencySec = 0;
                let latencyKnown = false;
                try {
                    if (video.seekable && video.seekable.length > 0) {
                        const seekableEnd = video.seekable.end(video.seekable.length - 1);
                        if (Number.isFinite(seekableEnd)) {
                            const calc = Math.max(0, seekableEnd - video.currentTime);
                            if (calc < 3600) {
                                latencySec = calc;
                                latencyKnown = true;
                            }
                        }
                    }
                } catch (e) {}
                if (!latencyKnown) {
                    console.log('[AD DEBUG] Latency unknown (seekable unavailable) — proceeding with reload');
                } else if (latencySec > 7) {
                    console.log('[AD DEBUG] Player playing but ' + latencySec.toFixed(1) + 's behind live — proceeding with reload to reset latency');
                } else {
                    console.log('[AD DEBUG] Skipping reload — player healthy (readyState=' + video.readyState + ', playing, latency=' + latencySec.toFixed(1) + 's)');
                    postTwitchWorkerMessage('ReloadSkipped');
                    return;
                }
            }
        }
        if (isReload) {
            const keys = ['video-quality', 'video-muted', 'volume', 'lowLatencyModeEnabled', 'persistenceEnabled'];
            const snapshot = new Map();
            let preserveSettings = true;
            try {
                for (const key of keys) snapshot.set(key, localStorage.getItem(key));
            } catch (error) {
                preserveSettings = false;
                console.log('[AD DEBUG] Player settings unavailable during recovery: ' + error.message);
            }
            const route = window.location.href;
            const channelName = getPlaybackChannelName(playerAndState);
            const isSameStream = current => channelName
                ? getPlaybackChannelName(current) === channelName : window.location.href === route;
            clearTimeout(doTwitchPlayerTask.pageRefreshTimer);
            doTwitchPlayerTask.pageRefreshTimer = null;
            const request = { promise: null, cancelled: false };
            let resolveRecovery, pollTimer, cleanupMute = () => {};
            let attempt = 0, maxAttempts = 2, needsUpgrade = false;
            let deadline = 0, observedVideo = null, initialTime = 0, playedVideo = null;
            let settingsAfterReload, preMutedVideo = null;
            // 'error-recovery' needs a new media player instance and a fresh token like a required 'early' reset.
            const replacePlayer = reloadKind === 'early' || reloadKind === 'error-recovery' || reloadKind === 'background-freeze';
            let hardReload = replacePlayer && !iosSoftReload;
            let refreshToken = replacePlayer;
            request.upgrade = () => {
                if (refreshToken) return;
                refreshToken = true;
                hardReload = !iosSoftReload;
                needsUpgrade = true;
                // A late upgrade still gets one hard attempt after both soft attempts started.
                maxAttempts = Math.max(2, attempt + 1);
            };
            const isCurrent = () => {
                const current = getPlayerAndState();
                return doTwitchPlayerTask.latestRecovery === request && !request.cancelled
                    && isSameStream(current) && !playerBufferState.userPauseIntent
                    && (!current?.state?.props?.content?.type || current.state.props.content.type === 'live');
            };
            const finish = (success, reason = 'cancelled') => {
                if (request.finished) return;
                request.finished = true;
                clearTimeout(pollTimer);
                if (!success) {
                    rollbackPreMute();
                    request.cancelled = true;
                    cleanupMute();
                }
                if (doTwitchPlayerTask.recovery === request) doTwitchPlayerTask.recovery = null;
                recordTASDiagnostic({ event: 'recovery-finished', success, reason: success ? 'progress' : reason, attempt });
                resolveRecovery(success);
                if (success) playerBufferState.recoveryFailedAt = 0;
                if (!success && reason === 'timeout' && attempt >= 2) {
                    // Lets the ad-backup stall watch retry once the player has had time to settle.
                    playerBufferState.recoveryFailedAt = Date.now();
                    schedulePageRefreshFallback(request, reloadKind === 'background-freeze');
                }
            };
            request.isCurrent = isCurrent;
            request.cancel = () => finish(false);
            request.promise = new Promise(resolve => { resolveRecovery = resolve; });
            doTwitchPlayerTask.recovery = request;
            doTwitchPlayerTask.latestRecovery = request;
            const muteWasChanged = () => {
                if (!preserveSettings) return false;
                try {
                    return localStorage.getItem('video-muted') !== settingsAfterReload.get('video-muted');
                } catch (error) {
                    preserveSettings = false;
                    console.log('[AD DEBUG] Could not read mute intent: ' + error.message);
                    return true;
                }
            };
            const rollbackPreMute = () => {
                const current = getPlayerAndState();
                if (preMutedVideo && doTwitchPlayerTask.latestRecovery === request
                    && isSameStream(current) && current?.state?.props?.content?.type === 'live'
                    && current.player?.getHTMLVideoElement?.() === preMutedVideo && !muteWasChanged()) {
                    preMutedVideo.muted = false;
                }
                preMutedVideo = null;
            };
            const restoreMute = () => {
                if (!isCurrent() || muteWasChanged() || snapshot.get('video-muted')?.includes('"default":true')) return;
                // The user muted the player themselves and vaft did not pre-mute it: leave it muted.
                if (playerBufferState.userMuteIntent && !preMutedVideo) return;
                const current = getPlayerAndState()?.player?.getHTMLVideoElement?.();
                if (current) {
                    playerBufferState.lastOwnMuteAt = Date.now();
                    current.muted = false;
                    playerBufferState.vaftEverUnmuted = true;
                }
            };
            const poll = () => {
                clearTimeout(pollTimer);
                if (!isCurrent() || document.pictureInPictureElement) { finish(false); return; }
                // Once the worker reports an ad break, let ad-break recovery own playback.
                // A background-freeze reload can otherwise keep replacing the player during the break.
                if (reloadKind === 'background-freeze' && playerBufferState.inAdBreak) { finish(false, 'ad-break'); return; }
                if (needsUpgrade) {
                    needsUpgrade = false;
                    reload();
                    return;
                }
                const current = getPlayerAndState();
                const video = current?.player?.getHTMLVideoElement?.();
                if (video && !video.ended && video.readyState >= 2) {
                    if (video !== observedVideo) {
                        observedVideo = video;
                        initialTime = video.currentTime;
                    }
                    if (playedVideo === video && video.paused && current.player.core?.paused && current.player.isPaused()) { finish(false); return; }
                    if (playedVideo !== video) {
                        playedVideo = video;
                        try {
                            current.player.play()?.catch?.(error => console.log('[AD DEBUG] Recovery play rejected: ' + error.message));
                        } catch (error) {
                            console.log('[AD DEBUG] Recovery play failed: ' + error.message);
                        }
                    }
                    if (!video.paused && video.currentTime > initialTime + 0.1) { finish(true); return; }
                }
                if (Date.now() >= deadline) {
                    if (attempt >= maxAttempts) {
                        console.log('[AD DEBUG] Player recovery stopped after ' + attempt + ' attempts');
                        finish(false, 'timeout');
                        return;
                    }
                    reload();
                    return;
                }
                pollTimer = setTimeout(poll, PlayerRecoveryPollInterval);
            };
            const reload = () => {
                if (!isCurrent() || document.pictureInPictureElement) { finish(false); return; }
                const current = getPlayerAndState();
                if (!current?.state?.setSrc) {
                    console.log('[AD DEBUG] Player recovery stopped: replacement player unavailable');
                    finish(false, 'unavailable');
                    return;
                }
                attempt++;
                deadline = Date.now() + PlayerRecoveryTimeout;
                observedVideo = null;
                playedVideo = null;
                playerBufferState.lastReloadAt = Date.now();
                playerBufferState.adStallStartAt = 0;
                playerBufferState.weJustPaused = Date.now();
                playerForMonitoringBuffering = null;
                playerBufferState.lastReloadDesc = (hardReload ? 'hard' : 'soft') + ', ' + (reloadKind || 'no kind');
                let preReloadVideo = null;
                try { preReloadVideo = getPlayerVideoElement(); } catch {}
                console.log('[AD DEBUG] Reloading Twitch player (' + (hardReload ? 'hard' : 'soft') + ', attempt ' + attempt + '/' + maxAttempts + ')' + (reloadKind ? ' — ' + reloadKind : ''));
                recordTASDiagnostic({ event: 'reload-start', attempt, hardReload });
                prepareMute();
                try { armFfzCompressorResume(preReloadVideo); } catch {}
                try {
                    current.state.setSrc({ isNewMediaPlayerInstance: hardReload, refreshAccessToken: refreshToken });
                } catch (error) {
                    console.log('[AD DEBUG] Player reload failed: ' + error.message);
                    finish(false, 'exception');
                    return;
                }
                postTwitchWorkerMessage('TriggeredPlayerReload');
                pollTimer = setTimeout(poll, PlayerRecoveryPollInterval);
            };
            try {
                if (preserveSettings && localStorageHookFailed && player.core?.state) {
                    localStorage.setItem('video-muted', JSON.stringify({ default: player.core.state.muted }));
                    localStorage.setItem('volume', player.core.state.volume);
                }
                if (preserveSettings && player.core?.state?.quality?.group) {
                    localStorage.setItem('video-quality', JSON.stringify({ default: player.core.state.quality.group }));
                }
                settingsAfterReload = preserveSettings ? new Map(keys.map(key => [key, localStorage.getItem(key)])) : new Map();
            } catch (error) {
                preserveSettings = false;
                console.log('[AD DEBUG] Could not preserve player settings: ' + error.message);
            }
            const prepareMute = () => {
                if (!hardReload) return;
                const video = getPlayerAndState()?.player?.getHTMLVideoElement?.();
                // A mute the user set (trackUserMuteIntent) is never "recovered": vaftEverUnmuted is true after
                // the first ad break, so without this a deliberate mid-session mute was undone after the next reload.
                const shouldRecover = playerBufferState.vaftEverUnmuted && RecoverFromSilentMute && !playerBufferState.userMuteIntent;
                if (video && video.muted && !shouldRecover && playerBufferState.vaftEverUnmuted && RecoverFromSilentMute && playerBufferState.userMuteIntent) {
                    console.log('[AD DEBUG] Hard reload: player muted by the user — keeping it muted (no silent re-mute recovery)');
                }
                if (video && (!video.muted || shouldRecover) && !snapshot.get('video-muted')?.includes('"default":true') && !muteWasChanged()) {
                    cleanupMute();
                    if (!video.muted) preMutedVideo = video;
                    playerBufferState.lastOwnMuteAt = Date.now();
                    video.muted = true;
                    const listener = event => {
                        if (event.target === getPlayerAndState()?.player?.getHTMLVideoElement?.()) {
                            restoreMute();
                            cleanupMute();
                        }
                    };
                    cleanupMute = () => {
                        for (const name of ['canplay', 'playing', 'loadeddata']) document.removeEventListener(name, listener, true);
                    };
                    for (const name of ['canplay', 'playing', 'loadeddata']) document.addEventListener(name, listener, true);
                    setTimeout(() => { restoreMute(); cleanupMute(); }, 4000);
                    setTimeout(restoreMute, 5500);
                }
            };
            request.poll = poll;
            reload();
            setTimeout(() => {
                if (!isCurrent()) return;
                try {
                    for (const [key, value] of preserveSettings ? snapshot : []) {
                        if (value !== null && localStorage.getItem(key) === settingsAfterReload.get(key)) {
                            localStorage.setItem(key, value);
                            settingsAfterReload.set(key, value);
                        }
                    }
                } catch (error) {
                    preserveSettings = false;
                    console.log('[AD DEBUG] Could not restore player settings: ' + error.message);
                }
                restoreMute();
                const video = getPlayerAndState()?.player?.getHTMLVideoElement?.();
                if (video?.buffered.length > 0 && video.readyState >= 3) {
                    const liveEdge = video.buffered.end(video.buffered.length - 1);
                    const drift = liveEdge - video.currentTime;
                    if (hardReload && drift > 5 && Number.isFinite(liveEdge) && liveEdge < 3600) {
                        video.currentTime = liveEdge;
                    } else if (drift > 2) {
                        startDriftCorrection(video);
                    }
                }
            }, 3000);
            return request.promise;
        }
    }
    window.reloadTwitchPlayer = () => {
        doTwitchPlayerTask(false, true);
    };
    function postTwitchWorkerMessage(key, value) {
        twitchWorkers.forEach((worker) => {
            worker.postMessage({key: key, value: value});
        });
    }
    async function handleWorkerFetchRequest(fetchRequest) {
        // 5s AbortController timeout. The worker uses this path for GQL requests
        // (access tokens + ad-spoof beacons). Without a timeout, a hung GQL endpoint
        // would block the worker's backup-search loop indefinitely (until browser's
        // ~30s default), turning a slow-network blip into a multi-second player
        // freeze during the ad break. 5s is well above normal Twitch GQL response
        // (<1s) but bounds worst-case wait. AbortError flows through the existing
        // catch + FailedBackupPlayerTypes lockout naturally.
        const controller = new AbortController();
        const timeoutMs = fetchRequest.timeout ?? 5000;
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const response = await window.realFetch(fetchRequest.url, {
                ...fetchRequest.options,
                signal: controller.signal
            });
            const responseBody = await response.text();
            clearTimeout(timeoutId);
            const responseObject = {
                id: fetchRequest.id,
                status: response.status,
                statusText: response.statusText,
                ok: response.ok,
                redirected: response.redirected,
                type: response.type,
                url: response.url,
                headers: Object.fromEntries(response.headers.entries()),
                body: responseBody
            };
            return responseObject;
        } catch (error) {
            clearTimeout(timeoutId);
            return {
                id: fetchRequest.id,
                error: error.name === 'AbortError' ? 'GQL fetch timeout (' + (timeoutMs / 1000) + 's)' : error.message
            };
        }
    }
    // Hook fetch() in the window scope to capture auth headers and modify player type requests
    function hookFetch() {
        console.log('[AD DEBUG] Window fetch hook installed');
        let hasLoggedHeaders = false;
        let realFetch = window.fetch;
        window.realFetch = realFetch;
        const rewritePlaybackBody = (body, playerType) => {
            if (!body.includes('PlaybackAccessToken')) return;
            let parsed;
            try { parsed = JSON.parse(body); } catch { return; }
            let replacedPlayerType = '';
            // Keep Twitch's picture-by-picture player on its own token.
            for (const operation of Array.isArray(parsed) ? parsed : [parsed]) {
                if (typeof operation?.operationName !== 'string' || !operation.operationName.includes('PlaybackAccessToken')) continue;
                const previousType = operation.variables?.playerType;
                if (!previousType || previousType === playerType || previousType === 'picture-by-picture') continue;
                replacedPlayerType = previousType;
                operation.variables.playerType = playerType;
            }
            if (!replacedPlayerType) return;
            console.log(`[AD DEBUG] Replaced '${replacedPlayerType}' player type with '${playerType}' player type`);
            return JSON.stringify(parsed);
        };
        window.fetch = maskAsNative(function(url, init) {
            const requestUrl = typeof url === 'string' ? url : url instanceof URL ? url.href : url instanceof Request ? url.url : '';
            if (requestUrl) {
                let gqlUrl;
                try { gqlUrl = new URL(requestUrl); } catch {}
                if (gqlUrl?.origin === 'https://gql.twitch.tv' && gqlUrl.pathname === '/gql' && !gqlUrl.username && !gqlUrl.password) {
                    const headers = new Headers(init?.headers ?? (url instanceof Request ? url.headers : undefined));
                    let deviceId = headers.get('X-Device-Id');
                    if (typeof deviceId !== 'string') {
                        deviceId = headers.get('Device-ID');
                    }
                    if (typeof deviceId === 'string' && GQLDeviceID != deviceId) {
                        GQLDeviceID = deviceId;
                        postTwitchWorkerMessage('UpdateDeviceId', GQLDeviceID);
                    }
                    if (typeof headers.get('Client-Version') === 'string' && headers.get('Client-Version') !== ClientVersion) {
                        postTwitchWorkerMessage('UpdateClientVersion', ClientVersion = headers.get('Client-Version'));
                    }
                    if (typeof headers.get('Client-Session-Id') === 'string' && headers.get('Client-Session-Id') !== ClientSession) {
                        postTwitchWorkerMessage('UpdateClientSession', ClientSession = headers.get('Client-Session-Id'));
                    }
                    if (typeof headers.get('Client-Integrity') === 'string' && headers.get('Client-Integrity') !== ClientIntegrityHeader) {
                        postTwitchWorkerMessage('UpdateClientIntegrityHeader', ClientIntegrityHeader = headers.get('Client-Integrity'));
                    }
                    if (typeof headers.get('Authorization') === 'string' && headers.get('Authorization') !== AuthorizationHeader) {
                        postTwitchWorkerMessage('UpdateAuthorizationHeader', AuthorizationHeader = headers.get('Authorization'));
                    }
                    if (!hasLoggedHeaders && GQLDeviceID && AuthorizationHeader) {
                        hasLoggedHeaders = true;
                        console.log('[AD DEBUG] GQL headers captured — DeviceId: ' + (GQLDeviceID ? 'yes' : 'no') + ', Auth: ' + (AuthorizationHeader ? 'yes' : 'no') + ', Integrity: ' + (ClientIntegrityHeader ? 'yes' : 'no'));
                    }
                    const fetchWithBody = body => realFetch.call(this, url, Object.create(init ?? null, {
                        body: { value: body, enumerable: true, writable: true }
                    }));
                    if (ForceAccessTokenPlayerType && typeof init?.body === 'string') {
                        const body = rewritePlaybackBody(init.body, ForceAccessTokenPlayerType);
                        if (body !== undefined) return fetchWithBody(body);
                    } else if (ForceAccessTokenPlayerType && url instanceof Request && init?.body == null
                        && !url.bodyUsed && !['GET', 'HEAD'].includes(url.method)) {
                        const forward = () => realFetch.apply(this, arguments);
                        let copy;
                        try { copy = url.clone(); } catch { return forward(); }
                        return copy.text().then(originalBody => {
                            const body = rewritePlaybackBody(originalBody, ForceAccessTokenPlayerType);
                            return body === undefined ? forward() : fetchWithBody(body);
                        }, forward);
                    }
                }
                if (isCsaiAdServerUrl(requestUrl)) {
                    const csaiType = requestUrl.includes('bp=midroll') ? 'midroll' : requestUrl.includes('bp=preroll') ? 'preroll' : 'unknown';
                    const blockCsai = BlockClientSideAds && isClientSideAdRequestUrl(requestUrl);
                    countCsaiRequest(csaiType, 'fetch', blockCsai);
                    if (blockCsai) {
                        // Fail it the way a network filter would, so the player treats it as no ad.
                        return Promise.reject(new TypeError('Failed to fetch'));
                    }
                }
            }
            return realFetch.apply(this, arguments);
        }, 'fetch');
        // Keep the ad blocker's request changes ahead of the optional Brave retry transport.
        window.fetch[Symbol.for('TwitchAdSolutions.wrapFetchTransport')] = wrap => {
            realFetch = wrap(realFetch);
            window.realFetch = realFetch;
        };
    }
    // Set up visibility overrides and localStorage hooks to preserve player state across reloads
    function getTASPlaybackSnapshot() {
        try {
            const current = getPlayerAndState();
            const video = current?.player?.getHTMLVideoElement?.();
            if (!video) return { available: false };
            const finite = value => Number.isFinite(value) ? value : null;
            const ranges = [];
            for (let i = 0; i < Math.min(video.buffered.length, 8); i++) {
                ranges.push({ start: finite(video.buffered.start(i)), end: finite(video.buffered.end(i)) });
            }
            let frames = null;
            try { frames = finite(video.getVideoPlaybackQuality?.().totalVideoFrames); } catch {}
            return {
                available: true, currentTime: finite(video.currentTime), readyState: finite(video.readyState),
                networkState: finite(video.networkState), paused: video.paused === true, ended: video.ended === true,
                seeking: video.seeking === true, buffered: ranges, decodedFrames: frames,
                mediaErrorCode: finite(video.error?.code), playerPaused: current.player.isPaused?.() === true,
                corePaused: !!current.player.core?.paused,
                live: current.state?.props?.content?.type === 'live',
                userPauseIntent: playerBufferState.userPauseIntent === true,
                inAdBreak: playerBufferState.inAdBreak === true, stripping: isActivelyStrippingAds === true,
                recoveryActive: !!doTwitchPlayerTask.recovery,
                lastReloadAgoMs: playerBufferState.lastReloadAt ? Math.max(0, Date.now() - playerBufferState.lastReloadAt) : null
            };
        } catch { return { available: false }; }
    }
    function getTASDiagnostics() {
        const state = window.__tasDiagnostics;
        if (!state) return null;
        return {
            schemaVersion: 2, evidence: 'local diagnostic events; not proof of live playback',
            script: state.script, version: state.version,
            elapsedMs: Math.max(0, Date.now() - state.startedAt),
            current: { ...state.current }, playback: getTASPlaybackSnapshot(), events: state.events.map(event => ({ ...event }))
        };
    }
    function recordTASDiagnostic(data) {
        if (typeof window === 'undefined' || !window.__tasDiagnostics) return;
        const state = window.__tasDiagnostics;
        const allowedEvents = ['backup-attempt', 'backup-selected', 'ad-start', 'ad-end', 'reload-request', 'pause-play', 'worker-error', 'reload-start', 'recovery-finished', 'recovery-blocked', 'page-refresh', 'pause-intent', 'pause-intent-cleared'];
        if (!allowedEvents.includes(data.event)) return;
        if (data.event === 'backup-selected' && data.playerType === state.current.backup && data.quality === state.current.quality) return;
        if (data.event === 'reload-request' || data.event === 'reload-start') state.current.recoveryOutcome = null;
        const entry = { atMs: Math.max(0, Date.now() - state.startedAt), event: data.event };
        if (data.event === 'page-refresh') state.current.recoveryOutcome = 'page-refresh-requested';
        if (data.event === 'pause-intent') entry.source = data.source === 'input' ? 'input' : 'inferred';
        if (data.event === 'pause-intent-cleared') entry.reason = ['play', 'player-playing', 'video-replaced'].includes(data.reason) ? data.reason : 'play';
        if (data.event === 'recovery-blocked') {
            entry.reason = ['unavailable', 'user-pause', 'not-live', 'paused'].includes(data.reason) ? data.reason : 'unavailable';
            state.current.recoveryOutcome = 'blocked-' + entry.reason;
        }
        if (data.event === 'reload-start' || data.event === 'recovery-finished') {
            entry.attempt = Number.isInteger(data.attempt) && data.attempt >= 0 && data.attempt <= 3 ? data.attempt : 0;
            if (data.event === 'reload-start') entry.hardReload = data.hardReload === true;
            else {
                entry.success = data.success === true;
                entry.reason = ['progress', 'timeout', 'unavailable', 'exception', 'cancelled'].includes(data.reason) ? data.reason : 'cancelled';
                state.current.recoveryOutcome = entry.success ? 'progress-observed' : entry.reason;
            }
        }
        if (data.playerType !== undefined) {
            entry.playerType = ['popout', 'embed', 'site', 'mobile_web', 'autoplay'].includes(data.playerType) ? data.playerType : 'unknown';
        }
        if (data.quality !== undefined) entry.quality = /^\d{1,5}x\d{1,5}$/.test(data.quality) ? data.quality : 'unknown';
        if (Number.isFinite(data.durationMs)) entry.durationMs = Math.min(60000, Math.max(0, data.durationMs));
        if (data.event === 'reload-request') {
            entry.reason = ['early', 'worker-error', 'error-recovery', 'background-freeze', 'normal'].includes(data.reason) ? data.reason : 'normal';
            state.current.recovery = entry.reason;
        }
        if (data.event === 'backup-selected') {
            state.current.backup = entry.playerType || 'unknown';
            state.current.quality = entry.quality || 'unknown';
        }
        if (data.event === 'ad-start' || data.event === 'ad-end') {
            state.current.inAdBreak = data.event === 'ad-start';
            state.current.backup = 'none';
            state.current.quality = 'unknown';
        }
        state.events.push(entry);
        if (state.events.length > 100) state.events.shift();
        state.render();
    }
    function initializeTASControls(script, version) {
        if (window.__tasDiagnostics || !document.body) return;
        const state = window.__tasDiagnostics = { script, version, startedAt: Date.now(), events: [],
            current: { backup: 'none', quality: 'unknown', recovery: 'none', inAdBreak: false }, render() {} };
        const host = document.createElement('div');
        host.id = 'tas-controls';
        host.style.cssText = 'position:fixed;right:12px;bottom:12px;z-index:2147483646';
        const root = host.attachShadow({ mode: 'open' });
        const style = document.createElement('style');
        style.textContent = `
            :host { font: 14px/1.5 system-ui, sans-serif; color: #eee; }
            button, input, select { font: inherit; }
            button { padding: 8px 12px; min-height: 36px; cursor: pointer; }
            button:focus-visible, input:focus-visible, select:focus-visible { outline: 3px solid #72bcff; outline-offset: 2px; }
            dialog { color: #eee; background: #202024; border: 1px solid #777; border-radius: 8px; padding: 24px; width: min(460px, calc(100vw - 64px)); max-height: calc(100dvh - 64px); overflow: auto; }
            dialog::backdrop { background: rgb(0 0 0 / 65%); }
            h2 { margin: 0 0 12px; font-size: 20px; }
            label { display: block; margin-top: 12px; }
            label.toggle { display: flex; align-items: center; gap: 8px; min-height: 32px; }
            input[type=checkbox] { width: 18px; height: 18px; flex: none; }
            summary { cursor: pointer; padding: 12px 0; }
            input:not([type=checkbox]), select, textarea { display: block; box-sizing: border-box; width: 100%; padding: 6px; }
            small { display: block; color: #ccc; }
            .actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 16px; }
            #details { background: #202024; padding: 8px; max-width: 320px; margin-bottom: 8px; }
            #feedback { min-height: 1.5em; }
            #event-list { max-height: 180px; overflow: auto; padding-left: 24px; }
            #bug-report { min-height: 180px; font: 12px/1.4 monospace; }
        `;
        root.appendChild(style);
        const create = (tag, parent, text) => {
            const node = document.createElement(tag);
            if (text) node.textContent = text;
            parent.appendChild(node);
            return node;
        };
        const details = create('div', root);
        details.id = 'details';
        details.hidden = true;
        const trigger = create('button', root, 'Ad blocker settings');
        trigger.type = 'button';
        trigger.setAttribute('aria-keyshortcuts', 'Alt+Shift+A');
        trigger.title = 'Open settings (Alt+Shift+A)';
        const dialog = create('dialog', root);
        dialog.setAttribute('aria-labelledby', 'tas-title');
        create('h2', dialog, 'Ad blocker settings').id = 'tas-title';
        create('p', dialog, script + ' ' + version + '. Changes apply after reloading Twitch.');
        const form = create('form', dialog);
        const definitions = [
            ['playerType', 'Token player type', 'popout', ['popout', 'embed', 'site', 'mobile_web', 'autoplay'], 'Autoplay may limit quality to 360p.'],
            ['reloadPlayerAfterAd', 'Prefer a reload after ads', true, 'boolean', 'Required recovery resets can still run when disabled.'],
            ['pinBackupPlayerType', 'Prefer the last working backup', script === 'vaft', 'boolean'],
            ['hideAdOverlay', 'Hide the blocking-ads banner', false, 'boolean'],
            ['showDiagnostics', 'Show backup and recovery status', false, 'boolean'],
            ['settingsButtonPosition', 'Settings button position', 'bottom-right', ['bottom-right', 'bottom-left', 'top-right', 'top-left']],
            ['hideSettingsButton', 'Hide settings button', false, 'boolean', 'Press Alt+Shift+A to reopen settings, including when the button is hidden.'],
            ['reloadCooldownSeconds', 'Reload cooldown in seconds', 30, [0, 3600, 1], '0 disables the cooldown.'],
            ['earlyReloadPollThreshold', 'Early reload poll threshold', 3, [0, 100, 1], '0 disables early reloads. A thin recovery cache can trigger sooner.']
        ];
        if (script === 'vaft') definitions.push(
            ['blockClientSideAds', 'Block client-side ads', true, 'boolean', 'Fails Twitch ad-server requests and removes the playlist cue for separate ad videos. Turn off if streams misbehave.'],
            ['pageRefreshFallback', 'Allow page refresh after other recovery failures', false, 'boolean', 'Background-freeze recovery can refresh even when this is off. A refresh requires two failed player resets and another 3 seconds without progress. At most once every 5 minutes per tab.'],
            ['driftCorrectionRate', 'Catch-up playback speed', 1.1, [0, 2, 0.05], '0 disables catch-up.'],
            ['preferLowQualityBackup', 'Allow low-quality backup recovery', true, 'boolean'],
            ['backupSwapFirst', 'Try backup streams before stripping', true, 'boolean'],
            ['fastAutoplayFirstTry', 'Reuse a successful autoplay fallback', true, 'boolean'],
            ['recoverFromSilentMute', 'Recover from silent player muting', true, 'boolean'],
            ['disableAdSpoofing', 'Disable ad-completion spoofing', true, 'boolean'],
            ['disablePostBreakWedge', 'Disable post-break video recovery', false, 'boolean'],
            ['disableReloadCap', 'Allow unlimited recovery reloads', false, 'boolean'],
            ['iosSoftReload', 'Preserve the player on Apple touch devices', true, 'boolean'],
            ['errorRecovery', 'Replace the player after a Twitch error screen', true, 'boolean', 'If Twitch shows an error (#1000-#4000) right after a vaft reload or during an ad break, replace the player once. At most 2 per 10 minutes.'],
            ['backgroundFreezeSeconds', 'Replace a frozen background tab player after (seconds)', 15, [0, 300, 1], 'If the tab is hidden and the playhead stops for this long, replace the player. 0 disables. At most 3 per 10 minutes.']
        );
        let advanced;
        const fields = definitions.map(([key, title, fallback, type, hint], index) => {
            if (index === 9) {
                advanced = create('details', form);
                create('summary', advanced, 'Advanced recovery settings');
            }
            const parent = advanced || form;
            const id = 'tas-' + key;
            const label = create('label', parent, title);
            label.htmlFor = id;
            const input = create(Array.isArray(type) && typeof type[0] === 'string' ? 'select' : 'input', parent);
            input.id = id;
            if (type === 'boolean') { input.type = 'checkbox'; label.className = 'toggle'; label.prepend(input); }
            else if (input.tagName === 'SELECT') {
                for (const value of type) { const option = create('option', input, value); option.value = value; }
            } else {
                input.type = 'number'; input.min = type[0]; input.max = type[1]; input.step = type[2]; input.required = true;
            }
            if (hint) {
                const help = create('small', parent, hint);
                help.id = id + '-hint'; input.setAttribute('aria-describedby', help.id);
            }
            return { key, fallback, type, input };
        });
        const feedback = create('p', form);
        feedback.id = 'feedback'; feedback.setAttribute('role', 'status');
        const timeline = create('details', form);
        timeline.id = 'timeline';
        create('summary', timeline, 'Playback timeline (last 20 events)');
        const eventList = create('ol', timeline);
        eventList.id = 'event-list';
        const bugReport = create('details', form);
        bugReport.id = 'bug-report-panel';
        create('summary', bugReport, 'Preview shareable bug report');
        const reportText = create('textarea', bugReport);
        reportText.id = 'bug-report';
        reportText.readOnly = true;
        reportText.rows = 12;
        const copyReport = create('button', bugReport, 'Copy report');
        copyReport.type = 'button';
        copyReport.hidden = true;
        const actions = create('div', form); actions.className = 'actions';
        const save = create('button', actions, 'Save settings'); save.type = 'submit';
        const reset = create('button', actions, 'Reset these settings'); reset.type = 'button';
        const download = create('button', actions, 'Export diagnostics'); download.type = 'button';
        const exportSettings = create('button', actions, 'Export settings'); exportSettings.type = 'button';
        const importSettings = create('button', actions, 'Import settings'); importSettings.type = 'button';
        const settingsFile = create('input', actions);
        settingsFile.type = 'file';
        settingsFile.accept = 'application/json,.json';
        settingsFile.hidden = true;
        const close = create('button', actions, 'Close'); close.type = 'button';
        const storageKey = key => 'twitchAdSolutions_' + key;
        const populate = defaults => {
            for (const field of fields) {
                const stored = defaults ? null : localStorage.getItem(storageKey(field.key));
                const value = stored ?? field.fallback;
                if (field.type === 'boolean') field.input.checked = String(value) === 'true';
                else field.input.value = value;
            }
        };
        state.render = () => {
            details.textContent = 'Backup: ' + state.current.backup + ' | Quality: ' + state.current.quality
                + ' | Last recovery request: ' + state.current.recovery
                + (state.current.recoveryOutcome ? ' (' + state.current.recoveryOutcome + ')' : '');
            eventList.replaceChildren();
            const recentEvents = state.events.slice(-20).reverse();
            if (!recentEvents.length) {
                create('li', eventList, 'No playback events yet.');
                return;
            }
            for (const event of recentEvents) {
                const seconds = (Math.max(0, Number(event.atMs) || 0) / 1000).toFixed(1) + 's';
                let description = event.event;
                if (event.event === 'backup-selected') description = 'Backup selected: ' + event.playerType + ' / ' + event.quality;
                else if (event.event === 'backup-attempt') description = 'Backup attempted: ' + event.playerType;
                else if (event.event === 'ad-start') description = 'Ad break started';
                else if (event.event === 'ad-end') description = 'Ad break ended';
                else if (event.event === 'reload-request') description = 'Recovery requested: ' + event.reason;
                else if (event.event === 'reload-start') description = 'Player reload started (attempt ' + event.attempt + ')';
                else if (event.event === 'recovery-finished') description = event.success
                    ? 'Recovery finished: playback progress observed' : 'Recovery finished: ' + event.reason;
                else if (event.event === 'recovery-blocked') description = 'Recovery blocked: ' + event.reason;
                else if (event.event === 'pause-intent') description = 'Pause intent: ' + event.source;
                else if (event.event === 'pause-intent-cleared') description = 'Pause intent cleared: ' + event.reason;
                else if (event.event === 'pause-play') description = 'Player pause/play requested';
                else if (event.event === 'worker-error') description = 'Worker error observed';
                else if (event.event === 'page-refresh') description = 'Page refresh requested';
                create('li', eventList, seconds + ' — ' + description);
            }
        };
        let previousFocus;
        const show = () => {
            if (dialog.open) return;
            previousFocus = document.activeElement;
            feedback.textContent = '';
            try { populate(false); } catch { feedback.textContent = 'Browser storage is unavailable. Settings cannot be saved.'; }
            dialog.showModal();
        };
        trigger.addEventListener('click', show);
        close.addEventListener('click', () => dialog.close());
        dialog.addEventListener('close', () => {
            if (!trigger.hidden) trigger.focus();
            else if (previousFocus?.isConnected && previousFocus !== host) previousFocus.focus();
        });
        document.addEventListener('keydown', event => {
            const target = event.composedPath()[0];
            if (event.repeat || event.isComposing || target?.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target?.tagName)) return;
            if (event.altKey && event.shiftKey && !event.ctrlKey && !event.metaKey && event.code === 'KeyA') {
                event.preventDefault();
                show();
            }
        });
        const applyPresentation = () => {
            const position = localStorage.getItem(storageKey('settingsButtonPosition'));
            const left = position === 'bottom-left' || position === 'top-left';
            const top = position === 'top-left' || position === 'top-right';
            host.style.left = left ? '12px' : 'auto';
            host.style.right = left ? 'auto' : '12px';
            host.style.top = top ? '12px' : 'auto';
            host.style.bottom = top ? 'auto' : '12px';
            trigger.hidden = localStorage.getItem(storageKey('hideSettingsButton')) === 'true';
            details.hidden = localStorage.getItem(storageKey('showDiagnostics')) !== 'true';
        };
        const persist = defaults => {
            const snapshot = new Map();
            try {
                for (const field of fields) snapshot.set(storageKey(field.key), localStorage.getItem(storageKey(field.key)));
                for (const field of fields) {
                    const key = storageKey(field.key);
                    if (defaults) localStorage.removeItem(key);
                    else localStorage.setItem(key, field.type === 'boolean' ? String(field.input.checked) : field.input.value);
                }
                applyPresentation();
                if (defaults) populate(true);
                feedback.textContent = 'Settings ' + (defaults ? 'reset' : 'saved') + '. Reload Twitch to apply playback changes.';
            } catch {
                for (const [key, value] of snapshot) {
                    try { if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value); } catch { /* Storage can remain unavailable. */ }
                }
                feedback.textContent = 'Could not save settings. Browser storage is unavailable.';
            }
        };
        form.addEventListener('submit', event => {
            event.preventDefault();
            if (form.reportValidity()) persist(false);
        });
        reset.addEventListener('click', () => persist(true));
        download.addEventListener('click', () => {
            const report = getTASDiagnostics();
            const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2) + '\n'], { type: 'application/json' }));
            const link = create('a', root);
            link.href = url; link.download = 'twitch-ad-solutions-diagnostics.json'; link.click(); link.remove();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
        });
        const downloadJson = (filename, value) => {
            const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2) + '\n'], { type: 'application/json' }));
            const link = create('a', root);
            link.href = url; link.download = filename; link.click(); link.remove();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
        };
        const formatEvent = event => {
            const seconds = (Math.max(0, Number(event.atMs) || 0) / 1000).toFixed(1) + 's';
            const label = event.event === 'backup-selected' ? 'Backup selected: ' + event.playerType + ' / ' + event.quality
                : event.event === 'ad-start' ? 'Ad break started'
                    : event.event === 'ad-end' ? 'Ad break ended'
                        : event.event === 'reload-request' ? 'Recovery requested: ' + event.reason
                            : event.event === 'reload-start' ? 'Player reload started (attempt ' + event.attempt + ')'
                                : event.event === 'recovery-finished' ? (event.success ? 'Recovery finished: playback progress observed' : 'Recovery finished: ' + event.reason)
                                    : event.event === 'recovery-blocked' ? 'Recovery blocked: ' + event.reason
                                        : event.event === 'pause-intent' ? 'Pause intent: ' + event.source
                                            : event.event === 'pause-intent-cleared' ? 'Pause intent cleared: ' + event.reason
                                                : event.event === 'backup-attempt' ? 'Backup attempted: ' + event.playerType
                                                    : event.event === 'pause-play' ? 'Player pause/play requested'
                                                        : event.event === 'page-refresh' ? 'Page refresh requested'
                                                            : 'Worker error observed';
            return seconds + ' — ' + label;
        };
        const generateBugReport = () => {
            const report = getTASDiagnostics();
            const safeEvents = report.events.slice(-20).map(event => ({
                atMs: event.atMs, event: event.event, playerType: event.playerType, quality: event.quality,
                reason: event.reason, attempt: event.attempt, success: event.success, source: event.source
            }));
            const scriptChoice = script + (TAS_INSTALL_METHOD === 'uBlock Origin' ? ' (uBlock Origin)' : ' (userscript)');
            reportText.value = [
                '### Before submitting, please check',
                '',
                '- [ ] I am using the latest version (not a permalink)',
                '- [ ] I have restarted my browser / disabled and re-enabled uBlock Origin',
                '- [ ] I have checked [Known Extension Conflicts](https://github.com/ryanbr/TwitchAdSolutions/blob/master/README.md#known-extension-conflicts)',
                '',
                '### Which script are you using?',
                '',
                scriptChoice,
                '',
                '### Script version',
                '',
                script + ' ' + report.version,
                '',
                '### Browser',
                '',
                'Please fill in (not collected by the script).',
                '',
                '### Install method',
                '',
                TAS_INSTALL_METHOD === 'userscript'
                    ? 'Please fill in your userscript manager (not detected by the script).'
                    : TAS_INSTALL_METHOD,
                '',
                '### What happened?',
                '',
                'Please describe what you saw and what you expected.',
                '',
                '**Local diagnostic summary** (local diagnostic events; not proof of live playback):',
                '- Elapsed: ' + (report.elapsedMs / 1000).toFixed(1) + ' seconds',
                '',
                '**Current status:**',
                '```json',
                JSON.stringify(report.current, null, 2),
                '```',
                ...(report.playback ? [
                    '',
                    '**Playback snapshot:**',
                    '```json',
                    JSON.stringify(report.playback, null, 2),
                    '```'
                ] : []),
                '',
                '**Recent events (oldest first):**',
                ...(safeEvents.length ? safeEvents.map(event => '- ' + formatEvent(event)).reverse() : ['- None recorded.']),
                '',
                '### Console output',
                '',
                '```shell',
                'Not collected. This report does not read browser console output.',
                '```',
                '',
                '### Other Twitch extensions installed',
                '',
                'Please list any other Twitch-related extensions (not detected by the script).',
                '',
                '### Troubleshooting',
                '',
                '- [ ] I have disabled ALL other Twitch-related extensions and the issue still occurs',
                '- [ ] Issue persists after clearing browser cache and restarting',
                '- [ ] Issue does NOT occur without the script installed',
                '',
                '> Review and complete this report before sharing. It contains no channel name, playlist URL, token, or request header.'
            ].join('\n');
            bugReport.open = true;
            copyReport.hidden = false;
        };
        copyReport.addEventListener('click', async () => {
            try {
                await navigator.clipboard.writeText(reportText.value);
                feedback.textContent = 'Bug report copied. Review it before sharing.';
            } catch {
                reportText.focus();
                reportText.select();
                feedback.textContent = 'Clipboard unavailable. The report is selected; copy it manually after reviewing.';
            }
        });
        const validSettingValue = (field, value) => {
            if (value === null) return null;
            if (typeof value !== 'string') throw new Error('Settings values must be strings or null.');
            if (field.type === 'boolean') {
                if (value !== 'true' && value !== 'false') throw new Error('Invalid value for ' + field.key + '.');
            } else if (Array.isArray(field.type) && typeof field.type[0] === 'string') {
                if (!field.type.includes(value)) throw new Error('Invalid value for ' + field.key + '.');
            } else {
                const number = Number(value);
                const [min, max, step] = field.type;
                const steps = (number - min) / step;
                if (!Number.isFinite(number) || number < min || number > max
                    || Math.abs(steps - Math.round(steps)) > 1e-8) throw new Error('Invalid value for ' + field.key + '.');
            }
            return value;
        };
        exportSettings.addEventListener('click', () => {
            try {
                const settings = Object.fromEntries(fields.map(field =>
                    [field.key, validSettingValue(field, localStorage.getItem(storageKey(field.key)))]));
                downloadJson('twitch-ad-solutions-settings.json', { schemaVersion: 1, script, settings });
                feedback.textContent = 'Settings backup downloaded.';
            } catch {
                feedback.textContent = 'Could not export settings. A saved value is invalid or browser storage is unavailable.';
            }
        });
        importSettings.addEventListener('click', () => settingsFile.click());
        settingsFile.addEventListener('change', async () => {
            const file = settingsFile.files?.[0];
            settingsFile.value = '';
            if (!file) return;
            const snapshot = new Map();
            try {
                if (file.size > 65536) throw new Error('Settings backup is too large to import.');
                const backup = JSON.parse(await file.text());
                if (!backup || backup.schemaVersion !== 1 || backup.script !== script
                    || !backup.settings || typeof backup.settings !== 'object' || Array.isArray(backup.settings)) {
                    throw new Error('This is not a compatible settings backup for ' + script + '.');
                }
                const byKey = new Map(fields.map(field => [field.key, field]));
                for (const key of Object.keys(backup.settings)) {
                    if (!byKey.has(key)) throw new Error('Unknown setting: ' + key + '.');
                    validSettingValue(byKey.get(key), backup.settings[key]);
                }
                for (const field of fields) snapshot.set(storageKey(field.key), localStorage.getItem(storageKey(field.key)));
                for (const [key, value] of Object.entries(backup.settings)) {
                    if (value === null) localStorage.removeItem(storageKey(key));
                    else localStorage.setItem(storageKey(key), value);
                }
                populate(false);
                applyPresentation();
                feedback.textContent = 'Settings imported. Reload Twitch to apply playback changes.';
            } catch (error) {
                for (const [key, value] of snapshot) {
                    try { if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value); } catch { /* Storage can remain unavailable. */ }
                }
                feedback.textContent = error instanceof Error ? error.message : 'Could not import settings.';
            }
        });
        const generateReport = create('button', actions, 'Generate bug report');
        generateReport.type = 'button';
        generateReport.addEventListener('click', generateBugReport);
        document.body.appendChild(host);
        try { applyPresentation(); } catch { /* Settings remain accessible without storage. */ }
        state.render();
        window.twitchAdSolutionsTools = { openSettings: show, diagnostics: getTASDiagnostics };
    }
    function onContentLoaded() {
        initializeTASControls('vaft', '68.5.66');
        if (document.getElementById('seventv-extension')) {
            console.log('[AD DEBUG] Warning: 7TV extension detected — may cause black screen or buffering issues. If you experience problems, try disabling 7TV.');
        }
        // Resume the player on tab focus if Twitch paused it during an ad on a hidden tab.
        // Previously also spoofed document.hidden / visibilityState / hasFocus and swallowed
        // the events on the capture phase. That broke other extensions that key off real
        // visibility (e.g. BetterTTV "Mute Invisible Player"). Resume-on-focus alone is
        // enough to keep playback alive across hidden→visible transitions during ads.
        // Sync'd with TTV-AB v6.5.0.
        let wasVideoPlaying = false;
        let hiddenPauseInputVideo = null;
        const noteHiddenPauseInput = event => {
            if (!event.isTrusted || !isDocumentHidden()) return;
            const code = event.code;
            const isMediaPause = code === 'MediaPause' || code === 'MediaPlayPause';
            const target = event.composedPath?.()[0] || event.target;
            const isPlayerPauseKey = (code === 'Space' || code === 'KeyK') &&
                (target?.tagName === 'VIDEO' || target?.closest?.('[data-a-target="player-play-pause-button"], [data-test-selector="player-play-pause-button"]'));
            if (!isMediaPause && !isPlayerPauseKey) return;
            const current = getPlayerAndState();
            const video = current?.player?.getHTMLVideoElement?.();
            if (video && current?.state?.props?.content?.type === 'live') hiddenPauseInputVideo = video;
        };
        document.addEventListener('keydown', noteHiddenPauseInput, true);
        const visibilityChange = () => {
            const playerAndState = getPlayerAndState();
            const video = playerAndState?.player?.getHTMLVideoElement?.();
            if (!video || playerAndState?.state?.props?.content?.type !== 'live') {
                wasVideoPlaying = false;
                return;
            }
            if (isDocumentHidden()) {
                hiddenPauseInputVideo = null;
                wasVideoPlaying = !video.paused && !video.ended;
                return;
            }
            if (!playerBufferState.hasStreamStarted) {
                playerBufferState.hasStreamStarted = true;
            }
            const userPausedWhileHidden = hiddenPauseInputVideo === video;
            if (wasVideoPlaying && !userPausedWhileHidden && !playerBufferState.userPauseIntent && !video.ended && video.paused) {
                video.play()?.catch?.(() => {});
            }
            wasVideoPlaying = false;
            hiddenPauseInputVideo = null;
        };
        document.addEventListener('visibilitychange', visibilityChange);
        // Hooks for preserving volume / resolution
        try {
            const keysToCache = [
                'video-quality',
                'video-muted',
                'volume',
                'lowLatencyModeEnabled',// Low Latency
                'persistenceEnabled',// Mini Player
            ];
            const cachedValues = new Map();
            const syncedRealValues = new Map();
            const loggedBypassKeys = new Set();
            for (let i = 0; i < keysToCache.length; i++) {
                const initial = localStorage.getItem(keysToCache[i]);
                cachedValues.set(keysToCache[i], initial);
                syncedRealValues.set(keysToCache[i], initial);
            }
            const realSetItem = localStorage.setItem;
            const realGetItem = localStorage.getItem;
            localStorage.setItem = maskAsNative(function(key, value) {
                if (cachedValues.has(key)) {
                    cachedValues.set(key, value);
                }
                realSetItem.apply(this, arguments);
                if (syncedRealValues.has(key)) {
                    try { syncedRealValues.set(key, realGetItem.call(this, key)); } catch {}
                }
            }, 'setItem');
            localStorage.getItem = maskAsNative(function(key) {
                if (cachedValues.has(key)) {
                    try {
                        const real = realGetItem.call(this, key);
                        if (real !== syncedRealValues.get(key)) {
                            syncedRealValues.set(key, real);
                            cachedValues.set(key, real);
                            if (!loggedBypassKeys.has(key)) {
                                loggedBypassKeys.add(key);
                                console.log('[AD DEBUG] Player setting "' + key + '" was changed without setItem (e.g. FFZ scroll-wheel volume) — using the new value');
                            }
                        }
                    } catch {}
                    return cachedValues.get(key);
                }
                return realGetItem.apply(this, arguments);
            }, 'getItem');
            window.addEventListener('storage', (e) => {
                try {
                    if (e.storageArea && e.storageArea !== localStorage) return;
                    const keys = e.key === null ? cachedValues.keys() : [e.key];
                    for (const key of keys) {
                        if (!cachedValues.has(key)) continue;
                        const value = realGetItem.call(localStorage, key);
                        syncedRealValues.set(key, value);
                        cachedValues.set(key, value);
                    }
                } catch {}
            });
            if (localStorage.getItem === realGetItem) {
                // These hooks are useful to preserve player state on player reload
                // Firefox doesn't allow hooking of localStorage functions but chrome does
                localStorageHookFailed = true;
            }
        } catch (err) {
            console.log('localStorageHooks failed ' + err)
            localStorageHookFailed = true;
        }
    }
    declareOptions(window);
    try {
        const lsReloadAfterAd = localStorage.getItem('twitchAdSolutions_reloadPlayerAfterAd');
        if (lsReloadAfterAd !== null) {
            ReloadPlayerAfterAd = lsReloadAfterAd === 'true';
        }
        const lsReloadCooldown = parseInt(localStorage.getItem('twitchAdSolutions_reloadCooldownSeconds'));
        if (!isNaN(lsReloadCooldown) && lsReloadCooldown >= 0) {
            ReloadCooldownSeconds = lsReloadCooldown;
        }
        const lsDisableReloadCap = localStorage.getItem('twitchAdSolutions_disableReloadCap');
        if (lsDisableReloadCap !== null) {
            DisableReloadCap = lsDisableReloadCap === 'true';
        }
        const lsDriftRate = parseFloat(localStorage.getItem('twitchAdSolutions_driftCorrectionRate'));
        if (!isNaN(lsDriftRate) && lsDriftRate >= 0) {
            DriftCorrectionRate = lsDriftRate;
        }
        const lsEarlyReload = parseInt(localStorage.getItem('twitchAdSolutions_earlyReloadPollThreshold'));
        if (!isNaN(lsEarlyReload) && lsEarlyReload >= 0) {
            EarlyReloadPollThreshold = lsEarlyReload;
        }
        const lsPlayerType = localStorage.getItem('twitchAdSolutions_playerType');
        if (lsPlayerType !== null) {
            ForceAccessTokenPlayerType = lsPlayerType;
        }
        const lsPinBackup = localStorage.getItem('twitchAdSolutions_pinBackupPlayerType');
        if (lsPinBackup !== null) {
            PinBackupPlayerType = lsPinBackup === 'true';
        }
        const lsPreferLow = localStorage.getItem('twitchAdSolutions_preferLowQualityBackup');
        if (lsPreferLow === 'false') {
            PreferLowQualityBackup = false;
            console.log('[AD DEBUG] PreferLowQualityBackup disabled via localStorage — sticky CSAI path only, no autoplay fallback or escape hatch');
        }
        const lsFastAutoplay = localStorage.getItem('twitchAdSolutions_fastAutoplayFirstTry');
        if (lsFastAutoplay === 'false') {
            FastAutoplayFirstTry = false;
            console.log('[AD DEBUG] FastAutoplayFirstTry disabled via localStorage — full Source-tier probe on every break (no autoplay fast-path)');
        }
        const lsLiveMarkerBreakEnd = localStorage.getItem('twitchAdSolutions_liveMarkerBreakEnd');
        if (lsLiveMarkerBreakEnd === 'true') {
            LiveMarkerBreakEnd = true;
            console.log('[AD DEBUG] LiveMarkerBreakEnd ENABLED via localStorage — a break ends once the live marker and four following live segments prove the ad block has ended');
        } else if (lsLiveMarkerBreakEnd !== null) {
            console.log('[AD DEBUG] twitchAdSolutions_liveMarkerBreakEnd is set to ' + JSON.stringify(lsLiveMarkerBreakEnd) + ' — stays OFF; it must be the exact string true');
        }
        const lsBackupSwapFirst = localStorage.getItem('twitchAdSolutions_backupSwapFirst');
        if (lsBackupSwapFirst === 'false') {
            BackupSwapFirst = false;
            console.log('[AD DEBUG] BackupSwapFirst disabled via localStorage — using sticky CSAI path (strip on native stream)');
        }
        const lsDisableAdSpoofing = localStorage.getItem('twitchAdSolutions_disableAdSpoofing');
        if (lsDisableAdSpoofing === 'false') {
            DisableAdSpoofing = false;
            console.log('[AD DEBUG] AdSpoofing enabled via localStorage opt-in; default is off. Spoof counts reset when the worker restarts.');
        }
        if (localStorage.getItem('twitchAdSolutions_errorRecovery') === 'false') {
            playerErrorState.enabled = false;
            console.log('[AD DEBUG] Player error recovery disabled via localStorage — no reload when Twitch shows an error after a vaft reload');
        }
        const lsRecoverFromSilentMute = localStorage.getItem('twitchAdSolutions_recoverFromSilentMute');
        if (lsRecoverFromSilentMute === 'false') {
            RecoverFromSilentMute = false;
            console.log('[AD DEBUG] RecoverFromSilentMute disabled via localStorage — hard-reload backstop respects already-muted state, mid-session manual mutes preserved across reloads');
        }
        const lsBlockClientSideAds = localStorage.getItem('twitchAdSolutions_blockClientSideAds');
        if (lsBlockClientSideAds === 'false') {
            BlockClientSideAds = false;
            console.log('[AD DEBUG] Client-side ad blocking DISABLED via localStorage — edge.ads.twitch.tv requests and twitch-maf-ad markers pass through');
        }
        const lsDisablePostBreakWedge = localStorage.getItem('twitchAdSolutions_disablePostBreakWedge');
        if (lsDisablePostBreakWedge === 'true') {
            DisablePostBreakWedge = true;
            console.log('[AD DEBUG] Post-break video-wedge recovery DISABLED via localStorage — audio-alive/video-frozen after a break will not be auto-recovered');
        }
        const lsDisableOfflineGuard = localStorage.getItem('twitchAdSolutions_disableOfflineGuard');
        if (lsDisableOfflineGuard === 'true') {
            DisableOfflineGuard = true;
            console.log('[AD DEBUG] Offline recovery guard DISABLED via localStorage');
        }
        const lsHideAdOverlay = localStorage.getItem('twitchAdSolutions_hideAdOverlay');
        if (lsHideAdOverlay === 'true') {
            const style = document.createElement('style');
            style.textContent = '.tas-adblock-overlay { display: none !important; }';
            (document.head || document.documentElement).appendChild(style);
        }
    } catch {}
    console.log('[AD DEBUG] Config: ReloadPlayerAfterAd = ' + ReloadPlayerAfterAd + ', ForceAccessTokenPlayerType = ' + ForceAccessTokenPlayerType + ', PinBackupPlayerType = ' + PinBackupPlayerType);
    // User mute intent: a mute/unmute of the player <video> within 1.5s of input aimed at the player (click,
    // drag or wheel on the player, or a key pressed outside a text field: Twitch's mute button, volume slider,
    // "m") is the user's choice; changes without such input are Twitch's own (autoplay policy, silent re-mute
    // after a reload, volume restore on a new media element). Typing in chat does not count, and neither does
    // vaft's own mute/unmute around a reload. Media events do not bubble, so listen in the capture phase on document.
    function trackUserMuteIntent() {
        const inPlayer = (el) => !!el && typeof el.closest === 'function' && !!el.closest('.video-player, [data-a-target="video-player"]');
        const isTextField = (el) => !!el && (el.isContentEditable === true || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName || ''));
        const markPointer = (e) => { if (inPlayer(e.target)) playerBufferState.lastUserInputAt = Date.now(); };
        document.addEventListener('pointerdown', markPointer, true);
        document.addEventListener('pointerup', markPointer, true);
        document.addEventListener('pointermove', (e) => { if (e.buttons) markPointer(e); }, true);// volume slider drag
        document.addEventListener('wheel', markPointer, { capture: true, passive: true });
        document.addEventListener('keydown', (e) => { if (!isTextField(e.target)) playerBufferState.lastUserInputAt = Date.now(); }, true);
        document.addEventListener('volumechange', (e) => {
            try {
                const target = e.target;
                if (!(target instanceof HTMLVideoElement) || target !== getPlayerVideoElement()) return;
                if (Date.now() - playerBufferState.lastOwnMuteAt < 1000) return;
                if (Date.now() - playerBufferState.lastUserInputAt > 1500) return;
                if (playerBufferState.userMuteIntent !== target.muted) {
                    playerBufferState.userMuteIntent = target.muted;
                    console.log('[AD DEBUG] User ' + (target.muted ? 'muted' : 'unmuted') + ' the player — ' + (target.muted ? 'reloads will keep it muted' : 'silent re-mute recovery active again'));
                }
            } catch {}
        }, true);
    }
    trackUserMuteIntent();
    hookWindowWorker();
    hookFetch();
    document.addEventListener('loadstart', onMediaEventForSeparateVideoAds, true);
    document.addEventListener('play', onMediaEventForSeparateVideoAds, true);
    // Hook XHR to detect CSAI ad requests that bypass fetch
    const realXHROpen = XMLHttpRequest.prototype.open;
    const realXHRSend = XMLHttpRequest.prototype.send;
    const blockedCsaiXhrs = new WeakSet();
    XMLHttpRequest.prototype.open = maskAsNative(function(method, url) {
        blockedCsaiXhrs.delete(this);
        const urlStr = typeof url === 'string' ? url : url instanceof URL ? url.href : '';
        if (isCsaiAdServerUrl(urlStr)) {
            const csaiType = urlStr.includes('bp=midroll') ? 'midroll' : urlStr.includes('bp=preroll') ? 'preroll' : 'unknown';
            const blockCsai = BlockClientSideAds && isClientSideAdRequestUrl(urlStr);
            countCsaiRequest(csaiType, 'xhr', blockCsai);
            if (blockCsai) blockedCsaiXhrs.add(this);
        }
        return realXHROpen.apply(this, arguments);
    }, 'open');
    XMLHttpRequest.prototype.send = maskAsNative(function() {
        if (blockedCsaiXhrs.has(this)) {
            // Report a network failure, as a blocked request would, instead of sending it.
            const xhr = this;
            setTimeout(function() {
                try {
                    xhr.dispatchEvent(new ProgressEvent('error'));
                    xhr.dispatchEvent(new ProgressEvent('loadend'));
                } catch {}
            }, 0);
            return;
        }
        return realXHRSend.apply(this, arguments);
    }, 'send');
    if (PlayerBufferingFix) {
        monitorPlayerBuffering();
        startBackgroundFreezeWatchdog();
    }
    if (document.readyState === "complete" || document.readyState === "interactive") {
        onContentLoaded();
    } else {
        window.addEventListener("DOMContentLoaded", function() {
            onContentLoaded();
        });
    }
    window.simulateAds = (depth) => {
        if (depth === undefined || depth < 0) {
            console.log('Ad depth parameter required (0 = no simulated ad, 1+ = use backup player for given depth)');
            return;
        }
        postTwitchWorkerMessage('SimulateAds', depth);
    };
    window.allSegmentsAreAdSegments = () => {
        postTwitchWorkerMessage('AllSegmentsAreAdSegments');
    };
})();
