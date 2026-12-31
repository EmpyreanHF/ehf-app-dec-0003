(function empyreanStartupSync() {
    'use strict';

    // 1. Re-run Firebase init if it hasn't loaded yet (handles slow CDN)
    var _fbRetry = 0;
    var _fbRetryTimer = setInterval(function() {
        _fbRetry++;
        if (window._firebaseLoaded) {
            clearInterval(_fbRetryTimer);
            console.log('[Empyrean] ✅ Firebase confirmed loaded on retry ' + _fbRetry);
            return;
        }
        if (typeof firebase !== 'undefined' && typeof window._initFirebase === 'function') {
            var ok = window._initFirebase();
            if (ok) { clearInterval(_fbRetryTimer); console.log('[Empyrean] ✅ Firebase initialized on retry ' + _fbRetry); }
        }
        if (_fbRetry >= 10) {
            clearInterval(_fbRetryTimer);
            console.warn('[Empyrean] Firebase did not load after 10 retries — running offline mode.');
        }
    }, 500);

    // 1b. FIX ("Missing or insufficient permissions" on messages/chats/presence,
    // chat thread stuck on "No messages yet"): firestore.rules allow messaging
    // for any request.auth != null, so these errors mean the tab has NO Firebase
    // Auth session at all — typical when the app restores a saved local login
    // (localStorage) but Firebase Auth can't restore its own session (on-device
    // "Preview" from a file path, blocked IndexedDB, expired token). Every
    // Firestore call then goes out unauthenticated and is denied. If the person
    // is logged in locally but Firebase has nobody signed in, fall back to an
    // anonymous Firebase session so those requests are authenticated. The rest
    // of the app already ignores anonymous sessions when resolving the real user
    // id (see _authUid in app-patch-openchat.js / app-fixes.js), so this never
    // replaces the person's own account. Runs at most once per page load and
    // needs Anonymous sign-in enabled in the Firebase console.
    var _anonTried = false;
    function _ensureFirebaseSession() {
        if (_anonTried) return;
        var auth = window.fbAuth;
        if (!window._firebaseLoaded || !auth || typeof auth.signInAnonymously !== 'function') return;
        if (auth.currentUser) { _anonTried = true; return; }
        if (window.isGuest !== false && !(window.EmpState && window.EmpState.isGuest === false)) return; // only for a logged-in local session
        _anonTried = true;
        auth.signInAnonymously().then(function () {
            console.log('[Empyrean] No Firebase session found — started an anonymous one so chat/Firestore requests are authenticated.');
        }).catch(function (e) {
            console.warn('[Empyrean] Could not start a Firebase session (is Anonymous sign-in enabled?):', e && (e.code || e.message));
        });
    }
    var _sessTries = 0;
    var _sessTimer = setInterval(function () {
        _sessTries++;
        _ensureFirebaseSession();
        if (_anonTried || _sessTries >= 20) clearInterval(_sessTimer);
    }, 1500);

    // 2. On page load, generate captcha if auth modal is visible or login view is open
    window.addEventListener('load', function() {
        var loginView = document.getElementById('login-view');
        var authModal = document.getElementById('auth-modal-overlay');
        if (loginView && authModal && authModal.classList.contains('show') && loginView.style.display !== 'none') {
            if (typeof window.generateCaptcha === 'function') window.generateCaptcha();
        }

        // 3. Re-register Google auth buttons after full page load (ensures no stale handlers)
        // The secondary Google auth patch already runs this, but we ensure one more time
        setTimeout(function() {
            if (!document.querySelector('.btn-google[data-gcl]')) {
                document.querySelectorAll('.btn-google').forEach(function(btn) {
                    if (btn._gcl) return; // already patched
                    btn._gcl = true;
                    btn.dataset.gcl = '1';
                    // The existing handler in the fix-pack IIFE handles clicks — this just marks them
                });
            }
        }, 300);

        // 4. Ensure Agora SDK availability flag is current
        window._agoraAvailable = (typeof AgoraRTC !== 'undefined');
        console.log('[Empyrean] Agora SDK available:', window._agoraAvailable);

        // 5. Fix any stale liveStreamData.isLive = true on fresh page load
        if (window.liveStreamData && window.liveStreamData.isLive && !window.liveStreamData._localStream) {
            window.liveStreamData.isLive = false;
            console.log('[Empyrean] Cleared stale live stream state on startup.');
        }
    });

    // 6. Expose debug helper
    window._empyreanDebug = function() {
        return {
            firebaseLoaded: window._firebaseLoaded,
            agoraAvailable: window._agoraAvailable,
            isGuest: window.isGuest,
            userState: window.userState ? { id: window.userState.id, email: window.userState.email, name: window.userState.fullName } : null,
            liveState: window.liveStreamData ? { isLive: window.liveStreamData.isLive, channel: window.liveStreamData._agoraChannel } : null,
            agoraStatus: window._agora ? window._agora.status() : 'not loaded'
        };
    };
    console.log('[Empyrean] 🚀 Platform startup sync complete. Debug: window._empyreanDebug()');

    // 7. Deep-link a shared post/reel URL to the actual content, for real
    // visitors — not just crawlers. server.js's OGP route already gives
    // link-preview bots (WhatsApp/Facebook/etc.) the right title/image for
    // a `?post=<id>` URL, but a *human* who taps that link was, until now,
    // just served the plain app with nothing reading the `post` param —
    // they landed on whichever section/loading state the app defaults to,
    // never the specific post. window.openPostById (app-thread.js) and
    // window.openReelViewer (app-reel.js) already do the hard part of
    // finding-or-waiting-for the right card; this just wires the URL to them
    // once, on boot, without touching either of those existing functions.
    (function _empyreanDeepLinkOnBoot() {
        var params;
        try { params = new URLSearchParams(window.location.search); } catch (e) { return; }
        var postId = params.get('post');
        if (!postId) return;

        function _openReelById(id) {
            // FIX (2026-08-07 — shared reel links opened the wrong reel, or
            // nothing): app-feed.js's own reels-grid renderer stamps each
            // card as `.reel-card` with `dataset.postId = reel.id` (see its
            // "Main reels grid" block) — there is no `.reel-item` class
            // anywhere in this codebase (that half of the old selector
            // could never match), and `[data-reel-id="id"]` was instead
            // matching the SMALL dashboard-slider thumbnail
            // (`.dashboard-reel-card`, which also carries a `data-reel-id`)
            // or one of the reel-viewer's own action buttons — never the
            // actual `#reels-grid-container .reel-card` element
            // window.openReelViewer() needs. Passing that wrong element
            // through as `clickedCard` meant openReelViewer's own
            // `card === clickedCard` match (used to pick which reel to
            // scroll to) could never succeed, so it silently opened
            // whichever reel happened to be first in the grid instead of
            // the one that was actually shared. Matching the SAME selector
            // app-feed.js renders to (`.reel-card`/`.reel-preview-card` +
            // `data-post-id` — the same pair openReelViewer's own
            // `allCards` query already looks for) fixes both the
            // wrong-reel mismatch and the dead `.reel-item` clause in one
            // pass, without touching app-feed.js or app-reel.js.
            function _findEl() {
                return document.querySelector(
                    '.reel-card[data-post-id="' + id + '"], .reel-preview-card[data-post-id="' + id + '"]'
                );
            }
            var existing = _findEl();
            if (existing) {
                setTimeout(function () { window.openReelViewer(existing); }, 250);
                return;
            }
            if (typeof window.navigateTo === 'function') window.navigateTo('reels');
            var attempts = 0, maxAttempts = 20; // ~10s at 500ms, matches openPostById's own timeout
            var poll = setInterval(function () {
                attempts++;
                var el = _findEl();
                if (el) {
                    clearInterval(poll);
                    setTimeout(function () { window.openReelViewer(el); }, 250);
                    return;
                }
                if (attempts >= maxAttempts) {
                    clearInterval(poll);
                    if (typeof window.showNotification === 'function') {
                        window.showNotification("That reel couldn't be found — it may have been deleted.", 'info');
                    }
                }
            }, 500);
        }

        function _go() {
            try { document.dispatchEvent(new CustomEvent('empyrean:deep-link-handled')); } catch (e) {}
            _routeSharedPost(postId);
        }

        /* FIX (2026-10-28 — tapping an Empyrean share link inside a chat reloaded the whole app in a new tab,
           waited for full init, then landed on the dashboard): the prefix routing below is now a standalone
           function, also exposed as window._empOpenSharedPost(id) so app-link-preview.js can open the shared
           photo/video/reel/status/listing/article directly inside the running app — no reload, no dashboard. */
        function _routeSharedPost(postId) {
            if (!postId) return;
            // FIX (share-link "redirects to the general dashboard first"
            // for a real human tapping a shared post/reel/listing/article/
            // status link): index.html's splash screen used to hide itself
            // on the generic 'empyrean-init-done' event alone — the exact
            // moment FINAL BOOT restores whatever section localStorage
            // says (often 'dashboard', or the last section visited),
            // which is BEFORE this function has even started looking for
            // the actual shared content ?post= points to. That unrelated
            // section was what got revealed first, with the real content
            // only swapping in a beat later once openPostById/
            // openReelViewer/etc. actually found it — exactly the
            // "redirected to the dashboard" symptom. Dispatching this the
            // instant hand-off happens lets index.html's splash wait for
            // THIS signal instead when a ?post= id is present, so the
            // person goes straight from splash to the shared content
            // without the unrelated section ever being shown in between.
            if (/^reel-/i.test(postId)) {
                if (typeof window.openReelViewer === 'function') _openReelById(postId);
            } else if (/^mkt-/i.test(postId)) {
                /* FIX (request — shared marketplace links, e.g. from the
                   WhatsApp auto-reply message, should open the actual
                   product listing for a human tapping the link, the same
                   way server.js's OGP route now resolves it for a
                   link-preview crawler — see app-marketplace.js's/
                   server.js's matching '?post=' comments). */
                if (typeof window._openListingDetailPage === 'function') window._openListingDetailPage(postId);
            } else if (/^news-/i.test(postId)) {
                /* FIX (2026-08-07 — news article links landed on the
                   dashboard instead of the article): openPostById
                   (app-thread.js) only ever searches `.impact-story`
                   elements, which news cards (`.news-list-item`, built by
                   app-news.js) never are, so a news- id could never
                   resolve through that path. app-news.js's own
                   openNewsArticleById() — added this session — knows how
                   to find/open its own card type, including falling back
                   to a direct Firestore read for an article older than
                   the 30-article in-memory cache. Same '?post=' server.js/
                   app-marketplace.js convention as the mkt- branch above. */
                if (typeof window.openNewsArticleById === 'function') window.openNewsArticleById(postId);
            } else if (/^status-/i.test(postId)) {
                /* FIX (2026-08-07 — "fix the status link"): statuses had no
                   opener AND no way to even generate a shareable link
                   before this session — app-status.js's openStatusById()
                   (added alongside a new Share button in the status
                   viewer) resolves the SAME id server.js's
                   _collectionForId() already maps to the 'statuses'
                   collection: the status doc's own id, 'status-<userId>' —
                   matching every existing Firestore write call site in
                   app-status.js. Falls back to a direct read for a status
                   older than the 60-doc listener cache, same shape as the
                   mkt-/news- branches above. */
                if (typeof window.openStatusById === 'function') window.openStatusById(postId);
            } else if (/^profile-/i.test(postId)) {
                /* FIX (request, 2026-08-11 — reel avatar tap should open the
                   author's profile in a brand-new tab): app-reel.js now
                   opens '?post=profile-<uid>' in a new tab instead of its
                   old in-app quick-preview sheet — a new tab has none of
                   this app's existing in-memory state, so it needs its own
                   bootstrap hook here, same '<prefix>-<id>' shape as every
                   other branch on this page. Strips the prefix back off to
                   get the plain uid renderUserProfile() already expects
                   (see app-profile.js's own renderUserProfile(userId)),
                   then routes to the Profile section the normal way. */
                var profileUid = postId.replace(/^profile-/i, '');
                if (profileUid && typeof window.renderUserProfile === 'function') {
                    window.renderUserProfile(profileUid);
                }
                if (typeof window.navigateTo === 'function') window.navigateTo('profile');
            } else if (typeof window.openPostById === 'function') {
                window.openPostById(postId);
            }
        }
        window._empOpenSharedPost = _routeSharedPost;

        // Wait for the app's real boot-complete signal (data listeners
        // attached, userState resolved) rather than firing on raw page
        // load — otherwise openPostById/openReelViewer poll against a DOM
        // that hasn't rendered anything yet. If the event already fired
        // before this listener attached (script load order), the short
        // fallback timer below still catches it.
        var _fired = false;
        function _runOnce() {
            if (_fired) return;
            _fired = true;
            _go();
        }
        document.addEventListener('empyrean-init-done', _runOnce);
        setTimeout(_runOnce, 6000); // soft ceiling in case the event never fires
    })();

    // 8. Deep-link straight to the Danger Zone's Delete Account control.
    // FEATURE (Google Play Console requires a public "account deletion"
    // URL in its Data Safety section — see joinempyrean.com's own listing).
    // This wires that exact URL, https://joinempyrean.com/?section=
    // settings&action=delete-account, to actually land on the real control
    // (#delete-account-btn, Settings > Security > Danger Zone) instead of
    // just opening the app to whatever section it defaults to.
    //
    // Deliberately drives the UI via the SAME synthetic click the person's
    // own tap would produce (.settings-tab[data-target="settings-security"]
    // .click()) rather than re-implementing tab-switching here — matches
    // this file's own convention just above (openPostById/openReelViewer
    // are called, never duplicated) and means this can never drift out of
    // sync with app-fixes.js's actual tab-switch handler.
    //
    // Never auto-clicks the delete button itself — only scrolls it into
    // view. Auto-triggering deletion (or even the tap-to-arm confirmation
    // state) from a URL a person could tap by accident, or that a crawler
    // could pre-fetch, would be a real safety hazard; landing them exactly
    // where the control is, with nothing armed yet, is the correct amount
    // of "deep link."
    (function _empyreanDeepLinkDeleteAccount() {
        var params;
        try { params = new URLSearchParams(window.location.search); } catch (e) { return; }
        if (params.get('section') !== 'settings' || params.get('action') !== 'delete-account') return;

        function _reveal() {
            var tab = document.querySelector('.settings-tab[data-target="settings-security"]');
            var btn = document.getElementById('delete-account-btn');
            if (!tab || !btn) return false;
            tab.click(); // reuses app-fixes.js's own delegated settings-tab handler
            setTimeout(function () {
                btn.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }, 150);
            return true;
        }

        function _go() {
            if (window.isGuest) {
                // Deletion requires a real session — send them to log in
                // first rather than landing on a settings page that can't
                // do anything for them yet.
                if (typeof window.showNotification === 'function') {
                    window.showNotification('Please log in to manage or delete your account.', 'info');
                }
                if (typeof window._openAuthModal === 'function') window._openAuthModal('login');
                return;
            }
            if (typeof window.navigateTo === 'function') window.navigateTo('settings');
            if (_reveal()) return;
            // Settings markup may not be attached yet on a cold load —
            // short poll, same ~10s ceiling _openReelById above already uses.
            var attempts = 0;
            var poll = setInterval(function () {
                attempts++;
                if (_reveal() || attempts >= 20) clearInterval(poll);
            }, 500);
        }

        var _fired = false;
        function _runOnce() { if (_fired) return; _fired = true; _go(); }
        document.addEventListener('empyrean-init-done', _runOnce);
        setTimeout(_runOnce, 6000);
    })();

    // 9. SPEED — compress images before every upload, app-wide.
    // FIX (2026-08-06 — "uploads are very slow"): every upload path in this
    // app (avatar, cover/profile photo, posts, reels, marketplace/business
    // listings, chat attachments, KYC selfies, news…) funnels through the
    // ONE shared window.uploadToCloudinary(file, folder) function (Firebase-
    // Storage-backed despite the legacy name — see Store_firebase.js /
    // app-fixes.js's own comments on it). Wrapping it ONCE, here, means
    // every one of those call sites gets faster uploads automatically and
    // consistently, instead of needing the same compression logic copy-
    // pasted into each feature file individually.
    //
    // A raw phone-camera photo is routinely 3-4MB+. Resizing to a sane max
    // dimension and re-encoding as JPEG before the network request cuts
    // that by roughly 70-90% in most cases — on a weak mobile connection
    // (the exact condition this device already shows — see app-patch-v26/
    // v31/v35's own throughput diagnostics) a smaller payload is the single
    // biggest lever available, regardless of which backend it's going to.
    // Videos are NOT re-encoded client-side (no cheap/lossless way to do
    // that in-browser) and upload unchanged, same as before this wrap.
    (function wrapUploadToCloudinaryWithCompression() {
        var MAX_DIM = 1600, QUALITY = 0.82;

        function compressIfImage(file) {
            return new Promise(function (resolve) {
                if (!file || !(file instanceof File) || !file.type ||
                    file.type.indexOf('image/') !== 0 || file.type === 'image/gif') {
                    resolve(file); return; // pass through videos, gifs (would lose animation), non-images
                }
                var img = new Image();
                var url = URL.createObjectURL(file);
                img.onload = function () {
                    URL.revokeObjectURL(url);
                    var w = img.naturalWidth, h = img.naturalHeight;
                    if (!w || !h) { resolve(file); return; }
                    if (w <= MAX_DIM && h <= MAX_DIM && file.size < 900 * 1024) { resolve(file); return; } // already small enough
                    var scale = Math.min(1, MAX_DIM / Math.max(w, h));
                    var cw = Math.round(w * scale), ch = Math.round(h * scale);
                    var canvas = document.createElement('canvas');
                    canvas.width = cw; canvas.height = ch;
                    canvas.getContext('2d').drawImage(img, 0, 0, cw, ch);
                    canvas.toBlob(function (blob) {
                        if (!blob || blob.size >= file.size) { resolve(file); return; } // didn't actually help — keep original
                        resolve(new File([blob], file.name || 'image.jpg', { type: 'image/jpeg' }));
                    }, 'image/jpeg', QUALITY);
                };
                img.onerror = function () { URL.revokeObjectURL(url); resolve(file); }; // can't decode — pass original through untouched
                img.src = url;
            });
        }

        function armWrap() {
            var target = window.uploadToCloudinary;
            if (typeof target !== 'function' || target._empCompressWrapped) return;
            var wrapped = function (file, folder) {
                return compressIfImage(file).then(function (optimized) {
                    return target.call(this, optimized, folder);
                }.bind(this));
            };
            wrapped._empCompressWrapped = true;
            window.uploadToCloudinary = wrapped;
            console.log('[Empyrean] ✅ uploadToCloudinary wrapped with client-side image compression — applies to every upload path app-wide.');
        }

        // window.uploadToCloudinary is defined by app-dom.js (or app-fixes.js's
        // fallback if that never loads) at DOMContentLoaded — poll briefly
        // rather than assuming it already exists at this point in the script
        // order, same retry-loop convention as this file's own Firebase check
        // above. Re-armed a couple more times afterward in case something
        // later reassigns window.uploadToCloudinary wholesale.
        var _tries = 0;
        var _armTimer = setInterval(function () {
            _tries++;
            if (typeof window.uploadToCloudinary === 'function' && !window.uploadToCloudinary._empCompressWrapped) {
                armWrap();
            }
            if (window.uploadToCloudinary && window.uploadToCloudinary._empCompressWrapped) {
                clearInterval(_armTimer);
            } else if (_tries >= 20) { // ~10s
                clearInterval(_armTimer);
                console.warn('[Empyrean] uploadToCloudinary never became available — image-compression wrap not applied.');
            }
        }, 500);
    })();
})();

/* The Premier page itself (was premier.html), one quoted line per line of HTML. */
var PREMIER_PAGE = [
"<!DOCTYPE html>",
"<html lang=\"en\" class=\"dark\">",
"<head>",
"  <meta charset=\"UTF-8\" />",
"  <meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\" />",
"  <title>Empyrean Premier — 3-Tier Streaming, Producer & Admin Module</title>",
"  <script src=\"https://cdn.tailwindcss.com\"></script>",
"  <script>",
"    tailwind.config = {",
"      darkMode: 'class',",
"      theme: {",
"        extend: {",
"          colors: {",
"            obsidian: '#0a0a0c',",
"            charcoal: '#141418',",
"            crimson: '#e50914',",
"            gold: '#d4af37',",
"          },",
"          fontFamily: {",
"            sans: ['Inter', 'system-ui', '-apple-system', 'sans-serif'],",
"          },",
"        },",
"      },",
"    };",
"  </script>",
"  <style>",
"    @import url('https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700;800&display=swap');",
"    body {",
"      background-color: #0a0a0c;",
"      color: #f3f4f6;",
"      font-family: 'Inter', system-ui, -apple-system, sans-serif;",
"      overflow-x: hidden;",
"    }",
"    .no-scrollbar::-webkit-scrollbar { display: none; }",
"    @media (max-width:640px){ header>div>div:first-child{display:none!important} header>div>div:last-child{width:100%} header>div>div:last-child>div:last-child{flex:1} header [id^=roleBtn-]{flex:1;justify-content:center;min-height:36px} }",
"    .no-scrollbar { -ms-overflow-style: none; scrollbar-width: none; }",
"    .glass {",
"      background: rgba(20, 20, 24, 0.80);",
"      backdrop-filter: blur(14px);",
"      -webkit-backdrop-filter: blur(14px);",
"      border: 1px solid rgba(255, 255, 255, 0.08);",
"    }",
"    .movie-card {",
"      transition: transform 0.25s cubic-bezier(0.2, 0.8, 0.2, 1), box-shadow 0.25s ease;",
"    }",
"    .movie-card:hover {",
"      transform: scale(1.04);",
"      z-index: 20;",
"      box-shadow: 0 18px 38px rgba(0, 0, 0, 0.75);",
"    }",
"    @media (max-height:500px) {",
"      #heroSection > div:first-child { height:60vh !important; min-height:180px; }",
"      .emp-player { height:calc(100vh - 120px) !important; min-height:200px; aspect-ratio:auto !important; }",
"      #adOverlay { padding:10px !important; overflow-y:auto; }",
"      #adOverlay > span { display:none; }",
"      #adOverlay > * { margin-top:6px !important; }",
"      #adOverlay h4 { font-size:18px !important; line-height:1.3 !important; }",
"    }",
"    #playerModal { align-items:flex-start !important; overflow-y:auto; -webkit-overflow-scrolling:touch; z-index:60; padding-bottom:32px !important; }",
"    #playerModal > div { margin:auto 0; flex-shrink:0; }",
"    .hero-gradient {",
"      background: linear-gradient(90deg, #0a0a0c 0%, rgba(10,10,12,0.88) 38%, rgba(10,10,12,0.18) 100%),",
"                  linear-gradient(0deg, #0a0a0c 0%, rgba(10,10,12,0.35) 28%, rgba(10,10,12,0.0) 60%);",
"    }",
"  </style>",
"</head>",
"<body class=\"min-h-screen antialiased\">",
"",
"  <!-- Top Navigation Bar -->",
"  <header class=\"fixed top-0 inset-x-0 z-50 glass border-b border-white/5\">",
"    <div class=\"max-w-[1440px] mx-auto px-4 sm:px-8 h-16 flex items-center justify-between gap-3\">",
"      <!-- Brand -->",
"      <div class=\"flex items-center gap-5\">",
"        <a href=\"#\" onclick=\"switchRole('viewer'); resetView();\" class=\"flex items-center gap-2.5 shrink-0\">",
"          <div class=\"w-8 h-8 rounded-lg bg-gradient-to-br from-crimson to-red-800 flex items-center justify-center shadow-lg shadow-red-900/40\">",
"            <svg class=\"w-4 h-4 text-white fill-current ml-0.5\" viewBox=\"0 0 24 24\">",
"              <path d=\"M8 5v14l11-7z\"/>",
"            </svg>",
"          </div>",
"          <span class=\"font-extrabold tracking-tight text-base sm:text-lg text-white\">",
"            EMPYREAN <span class=\"text-crimson font-black\">PREMIER</span>",
"          </span>",
"        </a>",
"",
"        <!-- Viewer Links -->",
"        <nav id=\"viewerNavLinks\" class=\"hidden xl:flex items-center gap-5 text-sm font-medium text-gray-300\">",
"          <button onclick=\"filterCategory('all')\" class=\"hover:text-white transition\">Home</button>",
"          <button onclick=\"filterCategory('free')\" class=\"hover:text-emerald-400 transition\">Free (Ads)</button>",
"          <button onclick=\"filterCategory('subscription')\" class=\"hover:text-blue-400 transition\">Premier Pass</button>",
"          <button onclick=\"filterCategory('tvod')\" class=\"hover:text-gold transition\">Rentals (PPV)</button>",
"        </nav>",
"      </div>",
"",
"      <!-- Right Controls -->",
"      <div class=\"flex items-center gap-2.5\">",
"        <!-- Mock Subscription Toggle -->",
"        <button",
"          id=\"subToggleBtn\"",
"          onclick=\"toggleSubscription()\"",
"          class=\"hidden sm:flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-bold border transition\"",
"          title=\"Toggle your Premier Pass subscription status\"",
"        >",
"          <span id=\"subDot\" class=\"w-2 h-2 rounded-full bg-gray-400\"></span>",
"          <span id=\"subText\">Premier Pass: OFF</span>",
"        </button>",
"",
"        <!-- Search -->",
"        <div id=\"searchWrapper\" class=\"relative hidden lg:block\">",
"          <svg class=\"w-4 h-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" viewBox=\"0 0 24 24\">",
"            <circle cx=\"11\" cy=\"11\" r=\"8\"/><path d=\"m21 21-4.3-4.3\"/>",
"          </svg>",
"          <input",
"            id=\"searchInput\"",
"            type=\"text\"",
"            placeholder=\"Search movies...\"",
"            oninput=\"handleSearch(this.value)\"",
"            class=\"w-44 pl-9 pr-3 py-1.5 rounded-full bg-white/10 border border-white/10 text-xs text-white placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-crimson/70 transition\"",
"          />",
"        </div>",
"",
"        <!-- Role Switcher Tabs -->",
"        <div class=\"flex items-center bg-black/50 border border-white/10 rounded-full p-1 text-xs font-semibold\">",
"          <button id=\"roleBtn-viewer\" onclick=\"switchRole('viewer')\" class=\"px-2.5 sm:px-3 py-1 rounded-full bg-crimson text-white transition\">",
"            Viewer",
"          </button>",
"          <button id=\"roleBtn-producer\" onclick=\"switchRole('producer')\" class=\"px-2.5 sm:px-3 py-1 rounded-full text-gray-300 hover:text-white transition\">",
"            Producer",
"          </button>",
"          <button id=\"roleBtn-admin\" onclick=\"switchRole('admin')\" class=\"px-2.5 sm:px-3 py-1 rounded-full text-gray-300 hover:text-white transition flex items-center gap-1.5\">",
"            Admin",
"            <span id=\"pendingBadge\" class=\"hidden px-1.5 py-0.2 rounded-full bg-gold text-black text-[10px] font-bold\">0</span>",
"          </button>",
"        </div>",
"      </div>",
"    </div>",
"  </header>",
"",
"  <!-- =========================",
"       VIEW 1: VIEWER CATALOG",
"       ========================= -->",
"  <main id=\"view-viewer\" class=\"pt-16\">",
"    <!-- Hero Featured Banner -->",
"    <section id=\"heroSection\" class=\"max-w-[1440px] mx-auto px-4 sm:px-8 pt-4\">",
"      <div class=\"relative w-full h-[230px] sm:h-[380px] rounded-2xl overflow-hidden bg-black\">",
"        <img id=\"heroBg\" src=\"\" alt=\"Featured Movie\" class=\"absolute inset-0 w-full h-full object-cover object-center\" />",
"        <div class=\"absolute inset-0 bg-gradient-to-t from-black via-black/50 to-transparent\"></div>",
"        <div class=\"absolute bottom-0 inset-x-0 p-4 sm:p-6 space-y-1.5\">",
"          <div id=\"heroBadges\" class=\"flex flex-wrap items-center gap-2 text-[10px] font-semibold uppercase tracking-wider\"></div>",
"          <h1 id=\"heroTitle\" class=\"text-2xl sm:text-5xl font-extrabold text-white leading-tight line-clamp-2\">Loading...</h1>",
"          <p id=\"heroDesc\" class=\"text-sm text-gray-300 truncate max-w-xl\"></p>",
"        </div>",
"      </div>",
"      <div class=\"grid grid-cols-2 sm:flex gap-3 mt-3\">",
"        <button id=\"heroPlayBtn\" class=\"flex items-center justify-center gap-2 min-h-[48px] px-4 rounded-xl bg-white text-black font-bold text-sm\">",
"          <svg class=\"w-5 h-5 fill-current shrink-0\" viewBox=\"0 0 24 24\"><path d=\"M8 5v14l11-7z\"/></svg>",
"          <span id=\"heroPlayText\" class=\"whitespace-nowrap\">Watch Now</span>",
"        </button>",
"        <button onclick=\"openSubModal()\" class=\"flex flex-col items-center justify-center min-h-[48px] px-4 rounded-xl text-gold border border-gold/30 font-semibold text-sm leading-tight\">",
"          <span>Premier Pass</span><span class=\"text-[11px]\">₦3,000/mo</span>",
"        </button>",
"      </div>",
"    </section>",
"",
"    <!-- Approved Movies Carousels -->",
"    <div id=\"catalogContainer\" class=\"max-w-[1440px] mx-auto px-4 sm:px-8 pb-20 space-y-10 mt-6 relative z-20\"></div>",
"  </main>",
"",
"  <!-- =========================",
"       VIEW 2: PRODUCER DASHBOARD",
"       ========================= -->",
"  <main id=\"view-producer\" class=\"hidden pt-24 pb-20 max-w-[1440px] mx-auto px-4 sm:px-8\">",
"    <div class=\"flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6\">",
"      <div>",
"        <span class=\"text-xs font-semibold uppercase tracking-wider text-gold\">Creator Studio</span>",
"        <h1 class=\"text-3xl font-extrabold text-white mt-1\">Producer Upload &amp; Earnings</h1>",
"        <p class=\"text-sm text-gray-400 mt-1\">Choose how your movie earns money: Free with Ads, Premier Pass Pool, or Pay-Per-View Rental (70/30 split).</p>",
"      </div>",
"      <button onclick=\"switchRole('admin')\" class=\"self-start sm:self-auto px-4 py-2 rounded-lg glass text-xs font-semibold text-gray-200 hover:bg-white/10 transition\">",
"        Switch to Admin Queue →",
"      </button>",
"    </div>",
"",
"    <!-- Producer Earnings Summary Cards -->",
"    <div class=\"grid grid-cols-1 sm:grid-cols-3 gap-4 mb-8\">",
"      <div class=\"glass rounded-2xl p-5 border-l-4 border-emerald-500\">",
"        <div class=\"text-xs text-gray-400 uppercase font-semibold\">Total Producer Payout (70% Share)</div>",
"        <div id=\"prodTotalEarnings\" class=\"text-3xl font-extrabold text-emerald-400 mt-1\">₦0</div>",
"        <p class=\"text-[11px] text-gray-400 mt-1\">TVOD rentals + AVOD ad share + SVOD pool</p>",
"      </div>",
"      <div class=\"glass rounded-2xl p-5 border-l-4 border-gold\">",
"        <div class=\"text-xs text-gray-400 uppercase font-semibold\">Pending Review</div>",
"        <div id=\"prodStatPending\" class=\"text-3xl font-extrabold text-white mt-1\">0</div>",
"        <p class=\"text-[11px] text-gray-400 mt-1\">Waiting for Admin approval</p>",
"      </div>",
"      <div class=\"glass rounded-2xl p-5 border-l-4 border-blue-500\">",
"        <div class=\"text-xs text-gray-400 uppercase font-semibold\">Approved &amp; Earning</div>",
"        <div id=\"prodStatApproved\" class=\"text-3xl font-extrabold text-white mt-1\">0</div>",
"        <p class=\"text-[11px] text-gray-400 mt-1\">Live on Empyrean Premier</p>",
"      </div>",
"    </div>",
"",
"    <div class=\"grid grid-cols-1 lg:grid-cols-12 gap-8\">",
"      <!-- Upload Form -->",
"      <div class=\"lg:col-span-5 glass rounded-2xl p-6 h-fit\">",
"        <h2 class=\"text-lg font-bold text-white mb-4\">Submit a New Movie</h2>",
"        <form id=\"producerForm\" onsubmit=\"handleProducerSubmit(event)\" class=\"space-y-4\">",
"          <div>",
"            <label class=\"block text-xs font-semibold text-gray-300 mb-1\">Production Studio / Producer Name *</label>",
"            <input id=\"prodName\" required type=\"text\" value=\"NollyVision Studios\" class=\"w-full px-3.5 py-2 rounded-lg bg-black/50 border border-white/15 text-sm text-white focus:outline-none focus:ring-2 focus:ring-crimson\" />",
"          </div>",
"          <div>",
"            <label class=\"block text-xs font-semibold text-gray-300 mb-1\">Movie Title *</label>",
"            <input id=\"upTitle\" required type=\"text\" placeholder=\"e.g. Lagos Horizon\" class=\"w-full px-3.5 py-2 rounded-lg bg-black/50 border border-white/15 text-sm text-white focus:outline-none focus:ring-2 focus:ring-crimson\" />",
"          </div>",
"          <div class=\"grid grid-cols-2 gap-3\">",
"            <div>",
"              <label class=\"block text-xs font-semibold text-gray-300 mb-1\">Genre</label>",
"              <select id=\"upGenre\" class=\"w-full px-3 py-2 rounded-lg bg-black/50 border border-white/15 text-sm text-white focus:outline-none focus:ring-2 focus:ring-crimson\">",
"                <option value=\"Sci-Fi\">Sci-Fi</option>",
"                <option value=\"Action\">Action</option>",
"                <option value=\"Drama\">Drama</option>",
"                <option value=\"Thriller\">Thriller</option>",
"                <option value=\"Documentary\">Documentary</option>",
"              </select>",
"            </div>",
"            <div>",
"              <label class=\"block text-xs font-semibold text-gray-300 mb-1\">Release Year</label>",
"              <input id=\"upYear\" type=\"number\" value=\"2026\" min=\"1950\" max=\"2030\" class=\"w-full px-3.5 py-2 rounded-lg bg-black/50 border border-white/15 text-sm text-white focus:outline-none focus:ring-2 focus:ring-crimson\" />",
"            </div>",
"          </div>",
"",
"          <!-- Monetization Tier Selector -->",
"          <div class=\"p-3.5 rounded-xl bg-black/40 border border-white/10 space-y-3\">",
"            <label class=\"block text-xs font-semibold text-gold uppercase tracking-wider\">Monetization Tier</label>",
"            <select id=\"upTier\" onchange=\"togglePriceInput()\" class=\"w-full px-3 py-2 rounded-lg bg-charcoal border border-white/15 text-sm text-white focus:outline-none focus:ring-2 focus:ring-gold\">",
"              <option value=\"free\">Free with Ads (AVOD — Ad Share)</option>",
"              <option value=\"subscription\">Premier Pass (SVOD — Ad-Free Pool)</option>",
"              <option value=\"tvod\">Pay-Per-View Rental (TVOD — 70% Split)</option>",
"            </select>",
"            <div id=\"priceFieldWrapper\" class=\"hidden\">",
"              <label class=\"block text-xs font-semibold text-gray-300 mb-1\">Rental Price (₦ NGN — 48hr Access)</label>",
"              <input id=\"upPrice\" type=\"number\" min=\"200\" step=\"100\" value=\"1500\" class=\"w-full px-3.5 py-2 rounded-lg bg-charcoal border border-gold/40 text-sm text-white focus:outline-none focus:ring-2 focus:ring-gold\" />",
"              <p class=\"text-[11px] text-gray-400 mt-1\">You earn <span class=\"text-emerald-400 font-bold\" id=\"splitPreview\">₦1,050</span> per rental (70%). Empyrean keeps 30%.</p>",
"            </div>",
"          </div>",
"",
"          <div>",
"            <label class=\"block text-xs font-semibold text-gray-300 mb-1\">Poster Image URL (optional)</label>",
"            <input id=\"upPoster\" type=\"url\" placeholder=\"https://images.unsplash.com/...\" class=\"w-full px-3.5 py-2 rounded-lg bg-black/50 border border-white/15 text-sm text-white focus:outline-none focus:ring-2 focus:ring-crimson\" />",
"          </div>",
"          <div>",
"            <label class=\"block text-xs font-semibold text-gray-300 mb-1\">Synopsis *</label>",
"            <textarea id=\"upDesc\" required rows=\"3\" placeholder=\"Brief description of the film...\" class=\"w-full px-3.5 py-2 rounded-lg bg-black/50 border border-white/15 text-sm text-white focus:outline-none focus:ring-2 focus:ring-crimson\"></textarea>",
"          </div>",
"          <button type=\"submit\" class=\"w-full py-2.5 rounded-lg bg-crimson hover:bg-red-700 text-white text-sm font-bold shadow-lg transition\">",
"            Submit for Admin Approval",
"          </button>",
"        </form>",
"      </div>",
"",
"      <!-- Producer Submissions Table -->",
"      <div class=\"lg:col-span-7 glass rounded-2xl p-6\">",
"        <div class=\"flex items-center justify-between mb-4\">",
"          <h2 class=\"text-lg font-bold text-white\">Your Catalog &amp; Earnings</h2>",
"          <span id=\"producerCount\" class=\"text-xs text-gray-400\">0 submissions</span>",
"        </div>",
"        <div id=\"producerSubmissionsList\" class=\"space-y-3\"></div>",
"      </div>",
"    </div>",
"  </main>",
"",
"  <!-- =========================",
"       VIEW 3: ADMIN APPROVAL QUEUE",
"       ========================= -->",
"  <main id=\"view-admin\" class=\"hidden pt-24 pb-20 max-w-[1440px] mx-auto px-4 sm:px-8\">",
"    <div class=\"mb-8\">",
"      <span class=\"text-xs font-semibold uppercase tracking-wider text-crimson\">Platform Moderation</span>",
"      <h1 class=\"text-3xl font-extrabold text-white mt-1\">Admin Approval Queue</h1>",
"      <p class=\"text-sm text-gray-400 mt-1\">Review producer submissions, verify their monetization tier, and publish to Empyrean Premier.</p>",
"    </div>",
"",
"    <div class=\"grid grid-cols-1 sm:grid-cols-3 gap-4 mb-8\">",
"      <div class=\"glass rounded-2xl p-5 border-l-4 border-gold\">",
"        <div class=\"text-xs text-gray-400 uppercase font-semibold\">Pending Review</div>",
"        <div id=\"statPending\" class=\"text-3xl font-extrabold text-white mt-1\">0</div>",
"      </div>",
"      <div class=\"glass rounded-2xl p-5 border-l-4 border-emerald-500\">",
"        <div class=\"text-xs text-gray-400 uppercase font-semibold\">Approved &amp; Live</div>",
"        <div id=\"statApproved\" class=\"text-3xl font-extrabold text-white mt-1\">0</div>",
"      </div>",
"      <div class=\"glass rounded-2xl p-5 border-l-4 border-red-500\">",
"        <div class=\"text-xs text-gray-400 uppercase font-semibold\">Rejected</div>",
"        <div id=\"statRejected\" class=\"text-3xl font-extrabold text-white mt-1\">0</div>",
"      </div>",
"    </div>",
"",
"    <section class=\"glass rounded-2xl p-6 mb-8\">",
"      <h2 class=\"text-lg font-bold text-white mb-4\">Pending Producer Submissions</h2>",
"      <div id=\"adminPendingList\" class=\"space-y-4\"></div>",
"    </section>",
"",
"    <section class=\"glass rounded-2xl p-6\">",
"      <h2 class=\"text-lg font-bold text-white mb-4\">Published &amp; Reviewed History</h2>",
"      <div id=\"adminHistoryList\" class=\"space-y-3\"></div>",
"    </section>",
"  </main>",
"",
"  <!-- =========================",
"       MODAL: VIDEO PLAYER + PRE-ROLL AD",
"       ========================= -->",
"  <div id=\"playerModal\" class=\"hidden fixed inset-0 z-50 bg-black/90 backdrop-blur-sm flex items-center justify-center p-4\">",
"    <div class=\"relative w-full max-w-5xl bg-charcoal rounded-2xl overflow-hidden shadow-2xl border border-white/10\">",
"      <div class=\"flex items-center justify-between px-5 py-3.5 border-b border-white/10\">",
"        <div>",
"          <h3 id=\"playerTitle\" class=\"text-white font-bold text-lg\">Movie Title</h3>",
"          <p id=\"playerMeta\" class=\"text-xs text-gray-400\">2026 • HD</p>",
"          <a href=\"mailto:support@joinempyrean.com?subject=Premier%20copyright%20report\" target=\"_blank\" class=\"text-xs text-gray-400 underline\">Report copyright</a>",
"        </div>",
"        <button onclick=\"closePlayerModal()\" class=\"p-2 rounded-full hover:bg-white/10 text-gray-300 hover:text-white transition\">",
"          <svg class=\"w-5 h-5\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" viewBox=\"0 0 24 24\">",
"            <path stroke-linecap=\"round\" stroke-linejoin=\"round\" d=\"M6 18L18 6M6 6l12 12\"/>",
"          </svg>",
"        </button>",
"      </div>",
"",
"      <div class=\"emp-player relative w-full h-[380px] sm:h-auto sm:aspect-video bg-black flex items-center justify-center overflow-hidden\">",
"        <img id=\"playerPoster\" src=\"\" alt=\"\" class=\"w-full h-full object-cover opacity-50\" />",
"        <div class=\"absolute inset-0 bg-gradient-to-t from-black/80 via-transparent to-black/30\"></div>",
"",
"        <!-- Pre-Roll Ad Overlay (for Free AVOD tier when not subscribed) -->",
"        <div id=\"adOverlay\" class=\"hidden absolute inset-0 z-20 bg-black/95 flex flex-col items-center justify-center p-6 text-center space-y-4\">",
"          <span class=\"px-3 py-1 rounded-full bg-amber-500/20 border border-amber-400/40 text-amber-300 text-xs font-bold uppercase tracking-wider\">",
"            Sponsored Pre-Roll Ad",
"          </span>",
"          <h4 class=\"text-2xl sm:text-3xl font-extrabold text-white\">Enjoy uninterrupted movies with <span class=\"text-gold\">Premier Pass</span></h4>",
"          <p class=\"text-sm text-gray-400 max-w-md\">Your movie starts in <span id=\"adCountdown\" class=\"text-white font-bold text-base\">20</span> seconds...</p>",
"          <div class=\"flex flex-wrap items-center justify-center gap-3 pt-2\">",
"            <button onclick=\"closePlayerModal(); openSubModal();\" class=\"px-5 py-2 rounded-lg bg-gold text-black font-bold text-xs hover:bg-yellow-400 transition\">",
"              Go Ad-Free (₦3,000/mo)",
"            </button>",
"            <button id=\"skipAdBtn\" disabled onclick=\"finishAd()\" class=\"px-5 py-2 rounded-lg bg-white/10 text-gray-400 font-semibold text-xs cursor-not-allowed transition\">",
"              Skip in 8s",
"            </button>",
"          </div>",
"        </div>",
"",
"        <button onclick=\"toggleSimPlay()\" class=\"relative z-10 w-16 h-16 rounded-full bg-crimson/90 hover:bg-crimson text-white flex items-center justify-center shadow-2xl transition\">",
"          <svg id=\"simPlayIcon\" class=\"w-7 h-7 fill-current ml-1\" viewBox=\"0 0 24 24\"><path d=\"M8 5v14l11-7z\"/></svg>",
"        </button>",
"",
"        <div class=\"absolute bottom-0 inset-x-0 p-4 space-y-2 z-10\">",
"          <div class=\"w-full h-1.5 bg-white/20 rounded-full overflow-hidden\">",
"            <div id=\"simProgress\" class=\"h-full bg-crimson w-0 transition-all duration-300\"></div>",
"          </div>",
"          <div class=\"flex items-center justify-between text-xs text-gray-300 font-medium\">",
"            <span id=\"simStatus\">Ready to stream • 1080p HD</span>",
"            <span>02:14:00</span>",
"          </div>",
"        </div>",
"      </div>",
"",
"      <div class=\"px-5 py-4\">",
"        <p id=\"playerDesc\" class=\"text-sm text-gray-300 leading-relaxed\"></p>",
"      </div>",
"    </div>",
"  </div>",
"",
"  <!-- =========================",
"       MODAL: PAY-PER-VIEW CHECKOUT (TVOD)",
"       ========================= -->",
"  <div id=\"rentModal\" class=\"hidden fixed inset-0 z-50 bg-black/85 backdrop-blur-sm flex items-center justify-center p-4\">",
"    <div class=\"w-full max-w-md glass rounded-2xl p-6 shadow-2xl border border-gold/30 space-y-5\">",
"      <div class=\"flex items-center justify-between\">",
"        <span class=\"px-2.5 py-0.5 rounded bg-gold/20 text-gold text-[11px] font-bold uppercase\">Pay-Per-View Rental</span>",
"        <button onclick=\"closeRentModal()\" class=\"text-gray-400 hover:text-white\"><svg class=\"w-4 h-4\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\"><path d=\"M6 6l12 12M18 6L6 18\"/></svg></button>",
"      </div>",
"      <div>",
"        <h3 id=\"rentTitle\" class=\"text-xl font-extrabold text-white\">Movie Title</h3>",
"        <p class=\"text-xs text-gray-400 mt-1\">48-hour unlimited HD ad-free streaming. Powered by Flutterwave.</p>",
"      </div>",
"      <div class=\"p-4 rounded-xl bg-black/50 border border-white/10 space-y-2 text-sm\">",
"        <div class=\"flex justify-between\">",
"          <span class=\"text-gray-400\">Rental Price</span>",
"          <span id=\"rentPriceDisplay\" class=\"font-bold text-white\">₦1,500</span>",
"        </div>",
"        <div class=\"hidden\">",
"          <span class=\"text-gray-400\">Producer Share (70%)</span>",
"          <span id=\"rentProducerShare\" class=\"text-emerald-400 font-semibold\">₦1,050</span>",
"        </div>",
"        <div class=\"hidden\">",
"          <span class=\"text-gray-400\">Empyrean Fee (30%)</span>",
"          <span id=\"rentPlatformShare\" class=\"text-gray-300 font-semibold\">₦450</span>",
"        </div>",
"      </div>",
"      <button onclick=\"confirmRental()\" class=\"w-full py-3 rounded-xl bg-gold hover:bg-yellow-400 text-black font-extrabold text-sm transition shadow-lg\">",
"        Pay with Flutterwave &amp; Watch Now",
"      </button>",
"    </div>",
"  </div>",
"",
"  <!-- =========================",
"       MODAL: PREMIER PASS SUBSCRIPTION (SVOD)",
"       ========================= -->",
"  <div id=\"subModal\" class=\"hidden fixed inset-0 z-50 bg-black/85 backdrop-blur-sm flex items-center justify-center p-4\">",
"    <div class=\"w-full max-w-md glass rounded-2xl p-6 shadow-2xl border border-blue-500/30 space-y-5\">",
"      <div class=\"flex items-center justify-between\">",
"        <span class=\"px-2.5 py-0.5 rounded bg-blue-500/20 text-blue-300 text-[11px] font-bold uppercase\">Monthly Subscription</span>",
"        <button onclick=\"closeSubModal()\" class=\"text-gray-400 hover:text-white\"><svg class=\"w-4 h-4\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\"><path d=\"M6 6l12 12M18 6L6 18\"/></svg></button>",
"      </div>",
"      <div>",
"        <h3 class=\"text-2xl font-extrabold text-white\">Empyrean Premier Pass</h3>",
"        <p class=\"text-xs text-gray-400 mt-1\">Ad-free access to the entire Free + Premier Pass library.</p>",
"      </div>",
"      <div class=\"text-3xl font-black text-white\">₦3,000 <span class=\"text-sm font-medium text-gray-400\">/ month</span></div>",
"      <ul class=\"space-y-2 text-sm text-gray-300\">",
"        <li>✓ Zero pre-roll ads on Free movies</li>",
"        <li>✓ Unlimited Premier Pass exclusive movies</li>",
"        <li>✓ Cancel anytime via Flutterwave billing</li>",
"        <li class=\"text-xs text-gray-400 pt-1\">* Brand-new Pay-Per-View rentals are billed separately.</li>",
"      </ul>",
"      <button onclick=\"activateSubscription()\" class=\"w-full py-3 rounded-xl bg-blue-600 hover:bg-blue-500 text-white font-bold text-sm transition shadow-lg\">",
"        Activate Premier Pass (Simulated)",
"      </button>",
"    </div>",
"  </div>",
"",
"  <!-- Toast -->",
"  <div id=\"toast\" class=\"hidden fixed bottom-6 right-6 z-50 glass px-4 py-3 rounded-xl border border-emerald-500/40 text-sm text-white shadow-2xl flex items-center gap-2.5\">",
"    <span class=\"w-2.5 h-2.5 rounded-full bg-emerald-400\"></span>",
"    <span id=\"toastMsg\">Notification</span>",
"  </div>",
"",
"  <script>",
"    let movies = [",
"      {",
"        id: 1,",
"        title: \"Obsidian Horizon\",",
"        producer: \"Empyrean Originals\",",
"        genre: \"Sci-Fi\",",
"        year: 2026,",
"        rating: \"9.4\",",
"        status: \"approved\",",
"        tier: \"tvod\",",
"        price: 1500,",
"        rentals: 42,",
"        views: 1240,",
"        poster: \"https://images.unsplash.com/photo-1534447677768-be436bb09401?auto=format&fit=crop&w=1400&q=80\",",
"        desc: \"A rogue astrophysicist intercepts a quantum signal from a vanishing star system, forcing humanity to race against time before Earth's magnetic grid collapses.\"",
"      },",
"      {",
"        id: 2,",
"        title: \"Eko After Dark\",",
"        producer: \"Mainland Pictures\",",
"        genre: \"Action\",",
"        year: 2026,",
"        rating: \"9.1\",",
"        status: \"approved\",",
"        tier: \"subscription\",",
"        price: 0,",
"        rentals: 0,",
"        views: 3820,",
"        poster: \"https://images.unsplash.com/photo-1519501025264-65ba15a82390?auto=format&fit=crop&w=1200&q=80\",",
"        desc: \"In a neon-lit coastal metropolis, an undercover cybersecurity specialist uncovers a syndicate manipulating the city's autonomous transit network.\"",
"      },",
"      {",
"        id: 3,",
"        title: \"Solaris Protocol\",",
"        producer: \"Aether Films\",",
"        genre: \"Sci-Fi\",",
"        year: 2025,",
"        rating: \"8.9\",",
"        status: \"approved\",",
"        tier: \"free\",",
"        price: 0,",
"        rentals: 0,",
"        views: 6410,",
"        poster: \"https://images.unsplash.com/photo-1451187580459-43490279c0fa?auto=format&fit=crop&w=1200&q=80\",",
"        desc: \"Orbital engineers aboard the last solar collector station must decide who returns home when a coronal mass ejection cuts off communications.\"",
"      },",
"      {",
"        id: 4,",
"        title: \"Velvet Syndicate\",",
"        producer: \"Kano Reel Co.\",",
"        genre: \"Thriller\",",
"        year: 2025,",
"        rating: \"8.8\",",
"        status: \"approved\",",
"        tier: \"free\",",
"        price: 0,",
"        rentals: 0,",
"        views: 4890,",
"        poster: \"https://images.unsplash.com/photo-1485846234645-a62644f84728?auto=format&fit=crop&w=1200&q=80\",",
"        desc: \"A seasoned detective tracks a phantom art forger across three continents, only to discover the paintings contain encrypted state secrets.\"",
"      },",
"      {",
"        id: 5,",
"        title: \"Midnight in Victoria\",",
"        producer: \"NollyVision Studios\",",
"        genre: \"Drama\",",
"        year: 2026,",
"        rating: \"NEW\",",
"        status: \"pending\",",
"        tier: \"tvod\",",
"        price: 1200,",
"        rentals: 0,",
"        views: 0,",
"        poster: \"https://images.unsplash.com/photo-1517604931442-7e0c8ed2963c?auto=format&fit=crop&w=1200&q=80\",",
"        desc: \"A young architect returns to Lagos to rescue her family's historic cinema, colliding with developers who want to demolish it before dawn.\"",
"      }",
"    ];",
"",
"    let isSubscribed = false;",
"    let rentedIds = new Set();",
"    let pendingRentMovie = null;",
"    let currentRole = 'viewer';",
"    let currentFilter = 'all';",
"    let searchQuery = '';",
"    let simTimer = null;",
"    let adTimer = null;",
"    let simProgress = 0;",
"",
"    function formatNaira(n) {",
"      return `₦${Number(n).toLocaleString('en-NG')}`;",
"    }",
"",
"    function tierBadge(m) {",
"      if (m.tier === 'tvod') {",
"        return rentedIds.has(m.id)",
"          ? `<span class=\"px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 text-[10px] font-bold\">RENTED</span>`",
"          : `<span class=\"px-2 py-0.5 rounded bg-gold/20 text-gold border border-gold/40 text-[10px] font-bold\">${formatNaira(m.price)} • Rent</span>`;",
"      }",
"      if (m.tier === 'subscription') {",
"        return `<span class=\"px-2 py-0.5 rounded bg-blue-500/20 text-blue-300 border border-blue-500/40 text-[10px] font-bold\">PREMIER PASS</span>`;",
"      }",
"      return `<span class=\"px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 text-[10px] font-bold\">${isSubscribed ? 'FREE • Ad-Free' : 'FREE • Ads'}</span>`;",
"    }",
"",
"    function calcProducerEarnings(m) {",
"      if (m.tier === 'tvod') return Math.round(m.rentals * m.price * 0.7);",
"      if (m.tier === 'subscription') return Math.round(m.views * 3.5);",
"      return Math.round(m.views * 1.5);",
"    }",
"",
"    function updateSubUI() {",
"      const btn = document.getElementById('subToggleBtn');",
"      const dot = document.getElementById('subDot');",
"      const text = document.getElementById('subText');",
"      if (isSubscribed) {",
"        btn.className = \"hidden sm:flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-bold border border-blue-400/50 bg-blue-500/20 text-blue-200 transition\";",
"        dot.className = \"w-2 h-2 rounded-full bg-blue-400\";",
"        text.textContent = \"Premier Pass: ACTIVE\";",
"      } else {",
"        btn.className = \"hidden sm:flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-bold border border-white/15 bg-white/5 text-gray-300 hover:text-white transition\";",
"        dot.className = \"w-2 h-2 rounded-full bg-gray-400\";",
"        text.textContent = \"Premier Pass: OFF\";",
"      }",
"    }",
"",
"    function toggleSubscription() {",
"      isSubscribed = !isSubscribed;",
"      updateSubUI();",
"      renderAll();",
"      showToast(isSubscribed ? \"Premier Pass activated! Ads removed.\" : \"Premier Pass turned off (Free mode).\");",
"    }",
"",
"    function openSubModal() { document.getElementById('subModal').classList.remove('hidden'); }",
"    function closeSubModal() { document.getElementById('subModal').classList.add('hidden'); }",
"    function activateSubscription() {",
"      isSubscribed = true;",
"      closeSubModal();",
"      updateSubUI();",
"      renderAll();",
"      showToast(\"Premier Pass activated! Enjoy ad-free streaming.\");",
"    }",
"",
"    function handleMovieClick(id) {",
"      const m = movies.find(x => x.id === id);",
"      if (!m) return;",
"      if (currentRole !== 'viewer') {",
"        openPlayerModal(m, true);",
"        return;",
"      }",
"      if (m.tier === 'tvod' && !rentedIds.has(m.id)) {",
"        pendingRentMovie = m;",
"        document.getElementById('rentTitle').textContent = m.title;",
"        document.getElementById('rentPriceDisplay').textContent = formatNaira(m.price);",
"        document.getElementById('rentProducerShare').textContent = formatNaira(Math.round(m.price * 0.7));",
"        document.getElementById('rentPlatformShare').textContent = formatNaira(Math.round(m.price * 0.3));",
"        document.getElementById('rentModal').classList.remove('hidden');",
"        return;",
"      }",
"      if (m.tier === 'subscription' && !isSubscribed) {",
"        openSubModal();",
"        return;",
"      }",
"      openPlayerModal(m, false);",
"    }",
"",
"    function closeRentModal() {",
"      document.getElementById('rentModal').classList.add('hidden');",
"      pendingRentMovie = null;",
"    }",
"",
"    function confirmRental() {",
"      if (!pendingRentMovie) return;",
"      const m = pendingRentMovie;",
"      rentedIds.add(m.id);",
"      m.rentals += 1;",
"      closeRentModal();",
"      renderAll();",
"      showToast(`Rented \"${m.title}\"! 70% credited to ${m.producer}.`);",
"      openPlayerModal(m, true);",
"    }",
"",
"    function openPlayerModal(movie, skipAd) {",
"      document.getElementById('playerTitle').textContent = movie.title;",
"      document.getElementById('playerMeta').textContent = `${movie.producer} • ${movie.genre} • ${movie.year}`;",
"      document.getElementById('playerPoster').src = movie.poster;",
"      document.getElementById('playerDesc').textContent = movie.desc;",
"      document.getElementById('playerModal').classList.remove('hidden');",
"      stopSimPlay();",
"",
"      const shouldShowAd = !skipAd && movie.tier === 'free' && !isSubscribed;",
"      const adOverlay = document.getElementById('adOverlay');",
"      if (adTimer) clearInterval(adTimer);",
"",
"      if (shouldShowAd) {",
"        let secs = 20;",
"        adOverlay.classList.remove('hidden');",
"        document.getElementById('adCountdown').textContent = secs;",
"        const skipBtn = document.getElementById('skipAdBtn');",
"        skipBtn.disabled = true;",
"        skipBtn.textContent = 'Skip in 8s';",
"        skipBtn.className = 'px-5 py-2 rounded-lg bg-white/10 text-gray-400 font-semibold text-xs cursor-not-allowed transition';",
"        adTimer = setInterval(() => {",
"          secs -= 1;",
"          document.getElementById('adCountdown').textContent = secs;",
"          if (secs <= 0) { finishAd(); return; }",
"          const wait = secs - 12;",
"          skipBtn.disabled = wait > 0;",
"          skipBtn.textContent = wait > 0 ? 'Skip in ' + wait + 's' : 'Skip Ad →';",
"          if (wait <= 0) skipBtn.className = 'px-5 py-2 rounded-lg bg-white text-black font-bold text-xs cursor-pointer transition';",
"        }, 1000);",
"      } else {",
"        adOverlay.classList.add('hidden');",
"      }",
"    }",
"",
"    function finishAd() {",
"      if (adTimer) clearInterval(adTimer);",
"      document.getElementById('adOverlay').classList.add('hidden');",
"      toggleSimPlay();",
"    }",
"",
"    function closePlayerModal() {",
"      stopSimPlay();",
"      if (adTimer) clearInterval(adTimer);",
"      document.getElementById('playerModal').classList.add('hidden');",
"    }",
"",
"    function toggleSimPlay() {",
"      if (simTimer) {",
"        stopSimPlay();",
"      } else {",
"        document.getElementById('simStatus').textContent = 'Streaming • 1080p HD';",
"        document.getElementById('simPlayIcon').innerHTML = '<path d=\"M6 19h4V5H6v14zm8-14v14h4V5h-4z\"/>';",
"        simTimer = setInterval(() => {",
"          simProgress = (simProgress + 1) % 101;",
"          document.getElementById('simProgress').style.width = `${simProgress}%`;",
"        }, 400);",
"      }",
"    }",
"",
"    function stopSimPlay() {",
"      if (simTimer) { clearInterval(simTimer); simTimer = null; }",
"      document.getElementById('simStatus').textContent = 'Paused • 1080p HD';",
"      document.getElementById('simPlayIcon').innerHTML = '<path d=\"M8 5v14l11-7z\"/>';",
"    }",
"",
"    function switchRole(role) {",
"      currentRole = role;",
"      ['viewer', 'producer', 'admin'].forEach(r => {",
"        document.getElementById(`view-${r}`).classList.toggle('hidden', r !== role);",
"        const btn = document.getElementById(`roleBtn-${r}`);",
"        btn.className = r === role",
"          ? \"px-2.5 sm:px-3 py-1 rounded-full bg-crimson text-white transition flex items-center gap-1.5\"",
"          : \"px-2.5 sm:px-3 py-1 rounded-full text-gray-300 hover:text-white transition flex items-center gap-1.5\";",
"      });",
"      renderAll();",
"    }",
"",
"    function statusBadge(status) {",
"      if (status === 'approved') return `<span class=\"px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/20 text-emerald-400 border border-emerald-500/30\">Approved</span>`;",
"      if (status === 'rejected') return `<span class=\"px-2 py-0.5 rounded-full text-[10px] font-bold bg-red-500/20 text-red-400 border border-red-500/30\">Rejected</span>`;",
"      return `<span class=\"px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/30\">Pending Review</span>`;",
"    }",
"",
"    function createCard(m) {",
"      return `",
"        <div onclick=\"handleMovieClick(${m.id})\" class=\"movie-card flex-none w-64 sm:w-72 rounded-xl overflow-hidden bg-charcoal border border-white/5 cursor-pointer relative group\">",
"          <div class=\"relative aspect-video w-full overflow-hidden\">",
"            <img src=\"${m.poster}\" alt=\"${m.title}\" class=\"w-full h-full object-cover group-hover:scale-105 transition duration-500\" />",
"            <div class=\"absolute top-2.5 left-2.5\">${tierBadge(m)}</div>",
"          </div>",
"          <div class=\"p-3.5 space-y-1\">",
"            <div class=\"flex items-center justify-between gap-2\">",
"              <h4 class=\"text-sm font-bold text-white truncate\">${m.title}</h4>",
"              <span class=\"text-[11px] font-semibold text-gold shrink-0\">${m.rating}</span>",
"            </div>",
"            <div class=\"flex items-center gap-2 text-[11px] text-gray-400\">",
"              <span>${m.genre}</span><span>•</span><span>${m.year}</span>",
"              <span class=\"ml-auto px-1.5 py-0.5 rounded bg-white/10 text-[10px] text-gray-200\">HD</span>",
"            </div>",
"          </div>",
"        </div>",
"      `;",
"    }",
"",
"    function renderViewer() {",
"      const approved = movies.filter(m => m.status === 'approved');",
"      const hero = approved[0];",
"      if (hero) {",
"        document.getElementById('heroBg').src = hero.poster;",
"        document.getElementById('heroTitle').textContent = hero.title;",
"        document.getElementById('heroDesc').textContent = hero.desc;",
"        document.getElementById('heroBadges').innerHTML = `",
"          <span class=\"px-2.5 py-0.5 rounded bg-crimson text-white\">Featured</span>",
"          ${tierBadge(hero)}",
"          <span class=\"text-gray-300\">${hero.genre} • ${hero.year}</span>",
"          <span class=\"text-gold\">${hero.rating}</span>",
"        `;",
"        document.getElementById('heroPlayText').textContent =",
"          (hero.tier === 'tvod' && !rentedIds.has(hero.id)) ? `Rent for ${formatNaira(hero.price)}` : 'Watch Now';",
"        document.getElementById('heroPlayBtn').onclick = () => handleMovieClick(hero.id);",
"      }",
"",
"      const container = document.getElementById('catalogContainer');",
"      const filtered = approved.filter(m => {",
"        const matchesSearch = m.title.toLowerCase().includes(searchQuery) || m.genre.toLowerCase().includes(searchQuery);",
"        const matchesCat = currentFilter === 'all' || m.tier === currentFilter;",
"        return matchesSearch && matchesCat;",
"      });",
"",
"      if (searchQuery || currentFilter !== 'all') {",
"        container.innerHTML = `",
"          <section class=\"pt-10\">",
"            <h2 class=\"text-xl font-bold text-white mb-4\">",
"              ${searchQuery ? `Search: \"${searchQuery}\"` : `${currentFilter.toUpperCase()} MOVIES`}",
"            </h2>",
"            ${filtered.length ? `<div class=\"flex flex-wrap gap-5\">${filtered.map(createCard).join('')}</div>` : `<p class=\"text-gray-400 text-sm\">No movies found.</p>`}",
"          </section>",
"        `;",
"        return;",
"      }",
"",
"      const freeMovies = approved.filter(m => m.tier === 'free');",
"      const subMovies = approved.filter(m => m.tier === 'subscription');",
"      const tvodMovies = approved.filter(m => m.tier === 'tvod');",
"",
"      container.innerHTML = `",
"        <section>",
"          <div class=\"flex items-center justify-between mb-4\">",
"            <h2 class=\"text-lg sm:text-xl font-bold text-white\">New Cinema Rentals (Pay-Per-View)</h2>",
"",
"          </div>",
"          <div class=\"flex gap-4 overflow-x-auto no-scrollbar pb-4\">${tvodMovies.map(createCard).join('') || '<p class=\"text-sm text-gray-400\">No rentals yet.</p>'}</div>",
"        </section>",
"        <section>",
"          <div class=\"flex items-center justify-between mb-4\">",
"            <h2 class=\"text-lg sm:text-xl font-bold text-white\">Premier Pass Exclusives (Ad-Free)</h2>",
"            <span class=\"text-xs text-blue-300\">Included with ₦3,000/mo Pass</span>",
"          </div>",
"          <div class=\"flex gap-4 overflow-x-auto no-scrollbar pb-4\">${subMovies.map(createCard).join('') || '<p class=\"text-sm text-gray-400\">No Premier Pass films yet.</p>'}</div>",
"        </section>",
"        <section>",
"          <div class=\"flex items-center justify-between mb-4\">",
"            <h2 class=\"text-lg sm:text-xl font-bold text-white\">Free to Watch (Ad-Supported)</h2>",
"            <span class=\"text-xs text-emerald-300\">${isSubscribed ? 'Ad-free with your Pass' : 'Short pre-roll ad'}</span>",
"          </div>",
"          <div class=\"flex gap-4 overflow-x-auto no-scrollbar pb-4\">${freeMovies.map(createCard).join('')}</div>",
"        </section>",
"      `;",
"    }",
"",
"    function renderProducer() {",
"      const pending = movies.filter(m => m.status === 'pending').length;",
"      const approved = movies.filter(m => m.status === 'approved').length;",
"      const totalEarnings = movies.reduce((sum, m) => sum + calcProducerEarnings(m), 0);",
"",
"      document.getElementById('prodTotalEarnings').textContent = formatNaira(totalEarnings);",
"      document.getElementById('prodStatPending').textContent = pending;",
"      document.getElementById('prodStatApproved').textContent = approved;",
"      document.getElementById('producerCount').textContent = `${movies.length} total items`;",
"",
"      document.getElementById('producerSubmissionsList').innerHTML = movies.map(m => `",
"        <div class=\"flex flex-col sm:flex-row sm:items-center gap-4 p-3.5 rounded-xl bg-black/40 border border-white/5\">",
"          <img src=\"${m.poster}\" alt=\"${m.title}\" class=\"w-full h-48 sm:w-56 sm:h-32 object-cover rounded-lg shrink-0\" />",
"          <div class=\"flex-1 min-w-0 space-y-1\">",
"            <div class=\"flex items-center gap-2 flex-wrap\">",
"              <h4 class=\"text-sm font-bold text-white truncate\">${m.title}</h4>",
"              ${statusBadge(m.status)}",
"              ${tierBadge(m)}",
"            </div>",
"            <p class=\"text-xs text-gray-400\">",
"              ${m.producer} • ${m.tier === 'tvod' ? `${m.rentals} rentals` : `${m.views} views`} •",
"              Earned: <span class=\"text-emerald-400 font-bold\">${formatNaira(calcProducerEarnings(m))}</span>",
"            </p>",
"            ${m.status === 'rejected' && m.note ? `<p class=\"text-xs text-red-400\">Reason: ${m.note}</p>` : ''}",
"          </div>",
"          <button onclick=\"openPlayerModal(${JSON.stringify(m).replace(/\"/g, '&quot;')}, true)\" class=\"px-3 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-xs font-semibold text-white shrink-0 transition\">",
"            Preview",
"          </button>",
"        </div>",
"      `).join('');",
"    }",
"",
"    function renderAdmin() {",
"      const pending = movies.filter(m => m.status === 'pending');",
"      const approved = movies.filter(m => m.status === 'approved');",
"      const rejected = movies.filter(m => m.status === 'rejected');",
"",
"      document.getElementById('pendingBadge').textContent = pending.length;",
"      document.getElementById('pendingBadge').classList.toggle('hidden', pending.length === 0);",
"      document.getElementById('statPending').textContent = pending.length;",
"      document.getElementById('statApproved').textContent = approved.length;",
"      document.getElementById('statRejected').textContent = rejected.length;",
"",
"      const pendingList = document.getElementById('adminPendingList');",
"      pendingList.innerHTML = pending.length ? pending.map(m => `",
"        <div class=\"flex flex-col md:flex-row gap-4 p-4 rounded-xl bg-black/50 border border-gold/20\">",
"          <img src=\"${m.poster}\" alt=\"${m.title}\" class=\"w-full h-48 md:w-56 md:h-32 object-cover rounded-lg shrink-0\" />",
"          <div class=\"flex-1 space-y-1.5\">",
"            <div class=\"flex items-center gap-2 flex-wrap\">",
"              <h3 class=\"text-base font-bold text-white\">${m.title}</h3>",
"              ${statusBadge(m.status)}",
"              ${tierBadge(m)}",
"            </div>",
"            <p class=\"text-xs text-gold font-medium\">By: ${m.producer} • ${m.genre} (${m.year})</p>",
"            <p class=\"text-xs text-gray-300 leading-relaxed\">${m.desc}</p>",
"            <div class=\"flex flex-wrap items-center gap-2.5 pt-2\">",
"              <button onclick=\"handleMovieClick(${m.id})\" class=\"px-3.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-xs font-semibold text-white transition\">Watch Preview</button>",
"              <button onclick=\"updateMovieStatus(${m.id}, 'approved')\" class=\"px-4 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-bold text-white transition\">Approve &amp; Publish</button>",
"              <button onclick=\"updateMovieStatus(${m.id}, 'rejected')\" class=\"px-4 py-1.5 rounded-lg bg-red-600/80 hover:bg-red-600 text-xs font-bold text-white transition\">Reject</button>",
"            </div>",
"          </div>",
"        </div>",
"      `).join('') : `<p class=\"text-sm text-gray-400\">All caught up! No pending movies.</p>`;",
"",
"      document.getElementById('adminHistoryList').innerHTML = movies.filter(m => m.status !== 'pending').map(m => `",
"        <div class=\"flex flex-col sm:flex-row gap-3 p-3 rounded-2xl bg-black/30 border border-white/10\">",
"          <img src=\"${m.poster}\" alt=\"${m.title}\" class=\"w-full h-48 sm:w-56 sm:h-32 object-cover rounded-xl shrink-0\" />",
"          <div class=\"flex-1 min-w-0 space-y-2\">",
"            <h4 class=\"text-lg font-bold text-white break-words\">${m.title}</h4>",
"            <p class=\"text-sm text-gray-400\">${m.producer} • ${m.genre}</p>",
"            <div class=\"flex flex-wrap items-center gap-2\">${tierBadge(m)} ${statusBadge(m.status)}</div>",
"            <div class=\"grid grid-cols-2 gap-2 pt-1\">",
"              <button onclick=\"handleMovieClick(${m.id})\" class=\"min-h-[44px] rounded-xl bg-white/10 text-sm font-semibold text-white\">Preview</button>",
"              ${m.status === 'approved'",
"                ? `<button onclick=\"updateMovieStatus(${m.id}, 'rejected')\" class=\"min-h-[44px] rounded-xl border border-red-500/40 text-sm font-semibold text-red-300\">Unpublish</button>`",
"                : `<button onclick=\"updateMovieStatus(${m.id}, 'approved')\" class=\"min-h-[44px] rounded-xl border border-emerald-500/40 text-sm font-semibold text-emerald-300\">Re-Approve</button>`",
"              }",
"            </div>",
"          </div>",
"        </div>",
"      `).join('');",
"    }",
"",
"    function togglePriceInput() {",
"      const tier = document.getElementById('upTier').value;",
"      document.getElementById('priceFieldWrapper').classList.toggle('hidden', tier !== 'tvod');",
"    }",
"",
"    document.getElementById('upPrice').addEventListener('input', (e) => {",
"      const val = parseInt(e.target.value, 10) || 0;",
"      document.getElementById('splitPreview').textContent = formatNaira(Math.round(val * 0.7));",
"    });",
"",
"    function handleProducerSubmit(e) {",
"      e.preventDefault();",
"      const producer = document.getElementById('prodName').value.trim();",
"      const title = document.getElementById('upTitle').value.trim();",
"      const genre = document.getElementById('upGenre').value;",
"      const year = parseInt(document.getElementById('upYear').value, 10) || 2026;",
"      const tier = document.getElementById('upTier').value;",
"      const price = tier === 'tvod' ? (parseInt(document.getElementById('upPrice').value, 10) || 1500) : 0;",
"      const poster = document.getElementById('upPoster').value.trim() || 'https://images.unsplash.com/photo-1536440136628-849c177e76a1?auto=format&fit=crop&w=1200&q=80';",
"      const desc = document.getElementById('upDesc').value.trim();",
"",
"      movies.unshift({",
"        id: Date.now(), title, producer, genre, year, rating: \"NEW\",",
"        status: \"pending\", tier, price, rentals: 0, views: 0, poster, desc",
"      });",
"",
"      document.getElementById('producerForm').reset();",
"      document.getElementById('prodName').value = producer;",
"      togglePriceInput();",
"      renderAll();",
"      showToast(`\"${title}\" submitted for Admin approval!`);",
"    }",
"",
"    function updateMovieStatus(id, newStatus) {",
"      const m = movies.find(x => x.id === id);",
"      if (!m) return;",
"      m.status = newStatus;",
"      renderAll();",
"      showToast(newStatus === 'approved' ? `\"${m.title}\" is now LIVE!` : `\"${m.title}\" rejected.`);",
"    }",
"",
"    function handleSearch(val) { searchQuery = val.trim().toLowerCase(); renderViewer(); }",
"    function filterCategory(cat) { currentFilter = cat; renderViewer(); }",
"    function resetView() { currentFilter = 'all'; searchQuery = ''; document.getElementById('searchInput').value = ''; renderViewer(); }",
"",
"    function showToast(msg) {",
"      const toast = document.getElementById('toast');",
"      document.getElementById('toastMsg').textContent = msg;",
"      toast.classList.remove('hidden');",
"      setTimeout(() => toast.classList.add('hidden'), 3500);",
"    }",
"",
"    function renderAll() {",
"      updateSubUI();",
"      renderViewer();",
"      renderProducer();",
"      renderAdmin();",
"    }",
"",
"    renderAll();",
"  </script>",
"</body>",
"</html>"
].join('\n');

/* Empyrean Premier: adds the nav entry and opens the Premier page inside the app.
   It runs in its own frame, so its styles and scripts cannot clash with yours. */
(function () {
  /* clapperboard (movie) icon, inline so the emoji/Font Awesome overrides cannot blank it */
  var ICON = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.2 6 3 11l-.9-2.4c-.3-1.1.3-2.2 1.3-2.5l13.5-4c1.1-.3 2.2.3 2.5 1.3Z"/><path d="m6.2 5.3 3.1 3.9"/><path d="m12.4 3.4 3.1 4"/><path d="M3 11h18v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/></svg>';
  var css = document.createElement('style');
  css.textContent =
    '#premier-view{position:fixed;top:0;left:0;right:0;bottom:60px;z-index:10050;background:#0a0a0c;display:none;flex-direction:column}' +
    '#premier-view.open{display:flex}' +
    '#premier-top{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 14px;background:#0a0a0c}' +
    '#premier-back{display:flex;align-items:center;justify-content:center;width:44px;height:44px;padding:0;border-radius:22px;border:1px solid #6e5a24;background:#17161b;color:#fff;font-weight:600;font-size:14px;cursor:pointer}' +
    '#premier-back span{display:flex;align-items:center;justify-content:center;width:32px;height:32px;border-radius:50%;background:#d9ae45;color:#17130a}' +
    '#premier-brand{display:none;color:#fff;font-weight:800;font-size:14px;letter-spacing:1px;white-space:nowrap}' +
    '#premier-brand b{color:#ff3b45}' +
    '@media(max-width:640px){#premier-brand{display:block}}' +
    /* footer: Premier shows as the open tab, and the tab underneath stops looking selected */
    '#mobile-bottom-nav .premier-btn .emp-nav-lb{color:#65676b!important}' +
    '#mobile-bottom-nav .premier-btn.active,#mobile-bottom-nav .premier-btn.active .emp-nav-lb{color:#c40d1a!important;font-weight:700}' +
    '#mobile-bottom-nav .premier-btn.active .emp-nav-pl{background:#fde4e6!important}' +
    '#mobile-bottom-nav .premier-btn.active::before{content:"";position:absolute;top:0;left:50%;width:32px;height:3px;margin-left:-16px;border-radius:2px;background:#c40d1a}' +
    'body.premier-open #mobile-bottom-nav .emp-nav-btn.active:not(.premier-btn){color:#65676b!important}' +
    'body.premier-open #mobile-bottom-nav .emp-nav-btn.active:not(.premier-btn) .emp-nav-pl{background:none!important}' +
    'body.premier-open #mobile-bottom-nav .emp-nav-btn.active:not(.premier-btn) .emp-nav-lb{color:transparent!important}' +
    '#premier-view iframe{flex:1;width:100%;border:0}' +
    'html body #app-container aside.sidebar .sidebar-nav li a.premier-link{display:flex;align-items:center;gap:11px;padding:11px 16px;text-decoration:none}' +
    '.premier-link .nav-icon-box{display:inline-flex;align-items:center;justify-content:center;width:24px;flex-shrink:0;color:#1B2B8B}';
  document.head.appendChild(css);

  function view() {
    var v = document.getElementById('premier-view');
    if (v) return v;
    v = document.createElement('div');
    v.id = 'premier-view';
    v.innerHTML = '<div id="premier-top"><button id="premier-back" type="button" aria-label="Back to Empyrean"><span><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg></span></button><div id="premier-brand">EMPYREAN <b>PREMIER</b></div></div>';
    var f = document.createElement('iframe');
    f.title = 'Empyrean Premier';
    f.allow = 'autoplay; fullscreen';
    f.onload = function () {
      var tries = 0;
      (function connect() {
        if (!v.isConnected) return;
        try {
          var d = f.contentDocument;
          if (!d.getElementById('producerForm')) return problem('Premier could not load. Please close it and open it again.');
          if (!window._firebaseLoaded && tries++ < 40) return setTimeout(connect, 500);
          if (!window._firebaseLoaded) return problem('Could not connect. Check your network and open Premier again.');
          if (!v.__authSeen) {
            var off = window.fbAuth.onAuthStateChanged(function () {
              setTimeout(function () { if (off) off(); }, 0);
              if (!v.__authSeen) { v.__authSeen = true; connect(); }
            });
            return;
          }
          var s = d.createElement('script');
          s.textContent = '(' + window.__premierLive.toString() + ')()';
          d.body.appendChild(s);
        } catch (e) { console.error('[premier] could not connect', e); }
      })();
    };
    function problem(text) {
      f.remove();
      if (location.protocol === 'file:' || location.protocol === 'content:') text = 'Premier cannot run from a file preview. Open it on your website or through your running server.';
      v.insertAdjacentHTML('beforeend', '<div style="color:#fff;padding:24px"><p>' + text + '</p><button type="button" style="margin-top:16px;padding:10px 22px;border:0;border-radius:10px;background:#d4af37;color:#111;font-weight:700">Try again</button></div>');
      v.lastChild.lastChild.onclick = function () { v.remove(); open(); };
    }
    f.srcdoc = PREMIER_PAGE;
    v.appendChild(f);
    document.body.appendChild(v);
    v.querySelector('#premier-back').onclick = close;
    return v;
  }
  /* footer indicator follows the Premier page */
  function mark() {
    var v = document.getElementById('premier-view'), on = !!(v && v.classList.contains('open'));
    document.body.classList.toggle('premier-open', on);
    var b = document.querySelector('#mobile-bottom-nav .premier-btn');
    if (!b) return;
    b.classList.toggle('active', on);
    if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  }
  function open() { view().classList.add('open'); mark(); }
  window.__premierOpen = open;
  function close() {
    var v = document.getElementById('premier-view');
    if (!v) return;
    if (!v.dataset.uploading) { v.remove(); return mark(); } /* removing it also stops any playback */
    var f = v.querySelector('iframe'); /* uploading: hide it instead, so the upload finishes */
    if (f && f.contentDocument) Array.prototype.forEach.call(f.contentDocument.querySelectorAll('video'), function (x) { x.pause(); });
    v.classList.remove('open');
    mark();
  }

  /* Your navigation is rebuilt by other scripts, so re-add the entry when needed. */
  function addEntries() {
    var nav = document.querySelector('#mobile-bottom-nav[data-emp-nav="final"]');
    if (nav && !nav.querySelector('.premier-btn')) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'emp-nav-btn premier-btn';
      b.setAttribute('aria-label', 'Premier');
      b.innerHTML = '<span class="emp-nav-pl">' + ICON + '</span><span class="emp-nav-lb">Premier</span>';
      b.onclick = function (e) { e.preventDefault(); e.stopPropagation(); open(); };
      var reels = nav.querySelector('[data-target="reels"]');
      nav.insertBefore(b, reels ? reels.nextSibling : null);
      mark();
    }
    var side = document.querySelector('.sidebar-nav');
    if (side && side.children.length && !side.querySelector('.premier-link')) {
      var li = document.createElement('li');
      li.innerHTML = '<a href="#" class="premier-link"><span class="nav-icon-box">' + ICON + '</span> <span>Empyrean Premier</span></a>';
      /* no "nav-link" class: the app's click handler would navigate Home and close Premier at once */
      li.firstChild.onclick = function (e) {
        e.preventDefault(); e.stopPropagation();
        var bar = document.querySelector('.sidebar'), shade = document.getElementById('content-overlay');
        if (bar) bar.classList.remove('open');
        if (shade) shade.classList.remove('show');
        document.body.classList.remove('modal-open');
        open();
      };
      side.appendChild(li);
    }
  }
  new MutationObserver(addEntries).observe(document.body, { childList: true, subtree: true });
  addEntries();
  document.addEventListener('empyrean-section-change', function () {
    if (window.__premierAuthUntil > Date.now()) return; /* producer is signing in */
    close();
  });
  document.addEventListener('click', function (e) {
    if (e.target.closest && e.target.closest('#mobile-bottom-nav .emp-nav-btn:not(.premier-btn)')) close();
  }, true);
})();

/* Premier thumbnails: three frames from the chosen video, or the uploader's own picture.
   The result is a small JPEG kept in the movie record; input.thumb() returns it. */
window.__premierThumbs = function (input) {
  if (!input || input.thumb) return;
  var d = input.ownerDocument, box = d.createElement('div'), chosen = '', run = 0;
  box.style.cssText = 'margin:10px 0';
  box.innerHTML = '<div style="font-size:12px;font-weight:700;margin-bottom:6px">Thumbnail</div><p role="status" style="font-size:12px;margin:0 0 6px">Choose a video and three thumbnails will appear here.</p><div style="display:flex;gap:8px"></div><label style="display:block;font-size:12px;margin-top:8px">Or use your own picture <input type="file" accept="image/*"></label>';
  input.insertAdjacentElement('afterend', box);
  var note = box.querySelector('p'), row = box.querySelector('div + p + div'), own = box.querySelector('input');
  input.thumb = function () { return chosen; };
  function shot(src, w, h) { /* fill a 640x360 frame */
    var c = d.createElement('canvas'), k = Math.max(480 / w, 270 / h);
    c.width = 480; c.height = 270; /* small enough to send with the movie details */
    c.getContext('2d').drawImage(src, (480 - w * k) / 2, (270 - h * k) / 2, w * k, h * k);
    return c.toDataURL('image/jpeg', 0.7);
  }
  function add(data, pick) {
    var b = d.createElement('button'); b.type = 'button'; b.setAttribute('aria-label', 'Use this thumbnail');
    b.style.cssText = 'flex:1;min-width:0;padding:0;border:3px solid transparent;border-radius:10px;overflow:hidden;background:none';
    b.innerHTML = '<img alt="" style="display:block;width:100%">'; b.firstChild.src = data;
    b.onclick = function () { chosen = data; Array.prototype.forEach.call(row.children, function (x) { x.style.borderColor = 'transparent'; x.setAttribute('aria-pressed', 'false'); }); b.style.borderColor = '#d9ae45'; b.setAttribute('aria-pressed', 'true'); };
    row.appendChild(b); if (pick) b.onclick();
  }
  function clear() { run++; chosen = ''; row.textContent = ''; note.textContent = 'Choose a video and three thumbnails will appear here.'; }
  input.addEventListener('change', function () {
    clear();
    var file = input.files[0]; if (!file) return;
    var turn = run, v = d.createElement('video'), at = [0.15, 0.45, 0.75], n = 0, src = URL.createObjectURL(file);
    function end(text) { note.textContent = text; URL.revokeObjectURL(src); }
    v.muted = true; v.playsInline = true; v.preload = 'auto';
    v.onerror = function () { if (turn === run) end('Could not read this video. Use your own picture instead.'); };
    v.onloadeddata = function () { if (turn === run) v.currentTime = (v.duration || 1) * at[0]; };
    v.onseeked = function () {
      if (turn !== run) return;
      add(shot(v, v.videoWidth, v.videoHeight), n === 0);
      if (++n < at.length) v.currentTime = (v.duration || 1) * at[n]; else end('Tap the frame you want.');
    };
    note.textContent = 'Making thumbnails...'; v.src = src;
  });
  own.addEventListener('change', function () {
    var file = own.files[0]; if (!file) return;
    var img = new Image(), src = URL.createObjectURL(file);
    img.onload = function () { add(shot(img, img.width, img.height), true); URL.revokeObjectURL(src); };
    img.onerror = function () { note.textContent = 'Could not read that picture.'; URL.revokeObjectURL(src); };
    img.src = src;
  });
  if (input.form) input.form.addEventListener('reset', clear);
};

/* a shared link (?premier=<movie id>) opens Premier on that film */
(function () {
  var id = Number((/[?&]premier=(\d+)/.exec(window.location.search) || [])[1]), tries = 0;
  if (!id) return;
  window.__premierWant = id;
  (function wait() {
    if (window._firebaseLoaded && window.__premierOpen) return setTimeout(window.__premierOpen, 2500);
    if (tries++ < 60) setTimeout(wait, 500);
  })();
})();

/* Premier live mode: runs inside the Premier page and uses the app's Firebase and Flutterwave. */
window.__premierLive = function () {
  var P = window.parent, $ = function (i) { return document.getElementById(i); };
  var db = P.fbDb, user = P.fbAuth && P.fbAuth.currentUser, uid = user ? user.uid : null;
  var admin = !!(P.isAdmin || (P.EmpState && P.EmpState.isAdmin));
  var sets = {}, stops = [], playing = 0;
  /* line icons (no emoji) */
  var PATHS = { back: 'M15 5l-7 7 7 7', up: 'M6 15l6-6 6 6', down: 'M6 9l6 6 6-6', heart: 'M12 20s-8-5-8-11a4.5 4.5 0 018-2.8A4.5 4.5 0 0120 9c0 6-8 11-8 11z',
    share: 'M12 15V4M7 8l5-5 5 5M5 13v7h14v-7', link: 'M10 14l4-4M9 8l2-2a4.2 4.2 0 016 6l-2 2M15 16l-2 2a4.2 4.2 0 01-6-6l2-2', full: 'M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5',
    sound: 'M4 10v4h4l5 4V6l-5 4zM16 9a4 4 0 010 6M19 7a8 8 0 010 10', mute: 'M4 10v4h4l5 4V6l-5 4zM17 10l4 4M21 10l-4 4', chat: 'M4 20l1.5-4A8 8 0 1112 20a8 8 0 01-4-1z',
    people: 'M9 11a3 3 0 100-6 3 3 0 000 6zM3 20c0-4 3-6 6-6s6 2 6 6M16 11a3 3 0 100-6M17 14c3 0 4 3 4 6', post: 'M5 19h4L19 9l-4-4L5 15zM13 7l4 4', send: 'M21 4L3 11l7 3 3 7zM10 14l5-5',
    mail: 'M3 6h18v12H3zM3 7l9 7 9-7', msg: 'M4 5h16v11H9l-5 4zM8 10h8', more: 'M5 12h.1M12 12h.1M19 12h.1', close: 'M6 6l12 12M18 6L6 18' };
  function ic(n, filled) { return '<svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="' + (filled ? 'currentColor' : 'none') + '" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" style="display:inline-block;vertical-align:middle;flex:none"><path d="' + PATHS[n] + '"/></svg>'; }
  /* this code runs in the frame; Firebase (in the app) only accepts the app's own objects */
  function own(o) { return P.JSON.parse(JSON.stringify(o)); }
  function api(path, body) {
    return Promise.resolve(user ? user.getIdToken() : '').then(function (t) {
      var h = { 'Content-Type': 'application/json' }; if (t) h.Authorization = 'Bearer ' + t;
      var go = function () { return P.fetch(path, { method: body ? 'POST' : 'GET', headers: h, body: body ? JSON.stringify(body) : undefined }); };
      return go().catch(function () {
        var slow = function () { throw new Error('Network is slow. Please try again.'); };
        return body ? slow() : new Promise(function (ok) { setTimeout(ok, 3000); }).then(go).catch(slow);
      });
    }).then(function (r) { return r.json().then(function (j) { if (!r.ok) throw new Error(j.error || r.status); return j; }); });
  }
  /* uploads are other people's text, and the page prints it as HTML */
  function clean(t) { return String(t || '').replace(/&/g, '＆').replace(/</g, '‹').replace(/>/g, '›').replace(/["`]/g, '”'); }
  function url(u) { if (/^data:image\/jpeg;base64,[A-Za-z0-9+\/=]+$/.test(u || '')) return u; return /^https:\/\//.test(u || '') ? u.replace(/["'<>\s]/g, encodeURIComponent) : ''; }
  function fail(e) { console.error('[premier]', e); showToast('Could not complete that: ' + (e.code || e.message)); }

  movies = []; rentedIds = new Set(); isSubscribed = false;
  /* replace the demo wording in premier.html with what the live app really does */
  var passBtn = document.querySelector('#subModal button[onclick="activateSubscription()"]');
  if (passBtn) passBtn.textContent = 'Pay with Flutterwave';
  document.querySelectorAll('#subModal li').forEach(function (li) {
    if (/Cancel anytime/.test(li.textContent)) li.textContent = '✓ 30 days of access, no automatic renewal';
  });
  $('prodName').defaultValue = '';
  var brand = document.querySelector('header a[href="#"]');
  if (brand) brand.addEventListener('click', function (e) { e.preventDefault(); });
  function merge() {
    var all = {};
    Object.keys(sets).forEach(function (k) { sets[k].forEach(function (m) { all[m.id] = m; }); });
    movies = Object.keys(all).map(function (k) { return all[k]; }).sort(function (a, b) { return b.id - a.id; });
    renderAll();
    var want = P.__premierWant;
    if (want && movies.some(function (m) { return m.id === want && m.status === 'approved'; })) { P.__premierWant = 0; handleMovieClick(want); }
    var none = !movies.some(function (m) { return m.status === 'approved'; });
    ['heroBadges', 'heroDesc', 'heroPlayBtn'].forEach(function (i) { $(i).style.display = none ? 'none' : ''; });
    if (none) $('heroTitle').textContent = 'Movies coming soon';
  }
  function shape(x) {
    return { id: Number(x.id), uid: x.uid, title: clean(x.title), producer: clean(x.producer), genre: clean(x.genre), desc: clean(x.desc),
      year: Number(x.year) || '', tier: x.tier, price: Number(x.price) || 0, status: x.status, poster: url(x.poster),
      rentals: Number(x.rentals) || 0, views: Number(x.views) || 0, rating: 'NEW', note: clean(x.note) };
  }
  var shown = '', told = false;
  function refresh() {
    return api('/api/premier/list').then(function (j) {
      if (admin && !j.reviewer && !told) { told = true; showToast('Not signed in as admin: ' + ((user && user.email) || 'no account') + '. Log in with your admin account.'); }
      var next = JSON.stringify(j.movies);
      if (next === shown) return;
      shown = next; sets = { server: j.movies.map(shape) }; merge();
    }).catch(fail);
  }
  window.__premierRefresh = refresh;
  refresh();
  var again = setInterval(refresh, 60000);
  stops.push(function () { clearInterval(again); });
  if (uid) stops.push(db.collection('premier_purchases').where('uid', '==', uid).onSnapshot(function (s) {
    rentedIds = new Set(); isSubscribed = false;
    s.docs.forEach(function (d) {
      var x = d.data(); if (!(x.expiresAt > Date.now())) return;
      if (x.type === 'sub') isSubscribed = true; else rentedIds.add(Number(x.movieId));
    });
    renderAll();
  }, fail));
  window.addEventListener('pagehide', function () { stops.forEach(function (f) { f(); }); });

  calcProducerEarnings = function (m) { return m.tier === 'tvod' ? Math.round(m.rentals * m.price * 0.7) : 0; };
  var drawProducer = renderProducer;
  renderProducer = function () { /* producers see only their own films and earnings */
    var all = movies; movies = all.filter(function (m) { return m.uid === uid; }); drawProducer(); movies = all;
  };

  function confirmPayment(data) {
    return api('/api/premier/confirm', data).then(function () { P.localStorage.removeItem('premierPending_' + uid); showToast('Payment successful.'); })
      .catch(function (e) { console.error('[premier]', e); showToast('Payment not yet confirmed: ' + e.message); });
  }
  function pay(amount, what, record) {
    if (!uid) return showToast('Please log in first.');
    P.initiateFlutterwavePayment({
      amount: amount, currency: 'NGN', purpose: 'premier_' + record.type, description: what,
      onSuccess: function (res, ref) {
        record.txRef = ref;
        try { P.localStorage.setItem('premierPending_' + uid, JSON.stringify(record)); } catch (e) {}
        confirmPayment(record);
      },
      onFailure: function () { showToast('Payment was not completed.'); } });
  }
  try { var waiting = uid && P.localStorage.getItem('premierPending_' + uid); if (waiting) confirmPayment(JSON.parse(waiting)); } catch (e) {}
  confirmRental = function () {
    var m = pendingRentMovie; if (!m) return; closeRentModal();
    pay(m.price, 'Rent ' + m.title, { type: 'rent', movieId: m.id, amount: m.price, expiresAt: Date.now() + 48 * 3600000 });
  };
  activateSubscription = function () {
    closeSubModal();
    pay(3000, 'Premier Pass, 30 days', { type: 'sub', amount: 3000, expiresAt: Date.now() + 30 * 86400000 });
  };

  var submit = document.querySelector('#producerForm button[type=submit]');
  submit.insertAdjacentHTML('beforebegin', '<div><label class="block text-xs font-semibold text-gray-300 mb-1">Movie file (MP4) *</label><input id="upVideo" type="file" accept="video/mp4,video/webm" required class="w-full text-sm text-gray-300"></div>');
  submit.insertAdjacentHTML('beforebegin', '<div><label class="block text-xs font-semibold text-gray-300 mb-1">Show my film for *</label><select id="upTerm" required class="w-full px-3 py-2 rounded-lg bg-charcoal border border-white/15 text-sm text-white"><option value="">Choose a period</option><option value="30">30 days</option><option value="90">90 days</option><option value="180">6 months</option><option value="365">1 year</option></select><p class="text-[11px] text-gray-400 mt-1">Starts on approval. When it ends, the film is removed and the contract ends. Earnings are paid monthly (minimum ₦5,000).</p></div>');
  /* payout bank account */
  document.getElementById('producerForm').insertAdjacentHTML('beforebegin', '<div class="space-y-2 mb-4"><p class="text-xs font-semibold text-gold">Payout bank account</p><p id="payState" class="text-xs text-gray-400"></p><select id="payBank" class="w-full px-3 py-2 rounded-lg bg-charcoal border border-white/15 text-sm text-white"><option value="">Choose your bank</option></select><input id="payNumber" inputmode="numeric" maxlength="10" placeholder="10-digit account number" class="w-full px-3 py-2 rounded-lg bg-black/50 border border-white/15 text-sm text-white"><button type="button" id="paySave" class="w-full py-2 rounded-lg bg-gold text-black text-sm font-bold">Save bank account</button></div>');
  var banksLoaded = false;
  function loadBanks() {
    if (banksLoaded || !user) return; banksLoaded = true;
    api('/api/premier/banks').then(function (j) {
      j.banks.forEach(function (b) { var o = document.createElement('option'); o.value = b.code; o.textContent = b.name; $('payBank').appendChild(o); });
      $('payState').textContent = j.saved ? 'Saved: ' + j.saved : 'Add it so you can be paid.';
    }).catch(function () { banksLoaded = false; });
  }
  $('payBank').addEventListener('focus', loadBanks);
  $('payBank').addEventListener('pointerdown', loadBanks);
  $('paySave').onclick = function () {
    api('/api/premier/payout-details', { bankCode: $('payBank').value, accountNumber: $('payNumber').value.trim() })
      .then(function (j) { $('payState').textContent = 'Saved: ' + j.saved; $('payNumber').value = ''; showToast('Bank account saved.'); }).catch(fail);
  };
  handleProducerSubmit = function (e) {
    e.preventDefault();
    if (!uid) return showToast('Please log in to upload.');
    var box = P.document.getElementById('premier-view');
    var file = $('upVideo').files[0], id = Date.now(), tier = $('upTier').value;
    var v = function (i) { return $(i).value.trim(); };
    var movie = { id: id, uid: uid, title: v('upTitle'), producer: v('prodName'), genre: v('upGenre'), year: Number(v('upYear')) || 2026,
      tier: tier, price: tier === 'tvod' ? Number(v('upPrice')) || 1500 : 0, desc: v('upDesc'), termDays: Number($('upTerm').value), status: 'pending', /* approved from the Admin Control Panel */ rentals: 0, views: 0,
      poster: $('upVideo').thumb() || v('upPoster') || 'https://images.unsplash.com/photo-1536440136628-849c177e76a1?w=1200' };
    /* private folder: only the server can hand out a viewing link */
    var ref = P.fbStorage.ref('premier/' + uid + '/' + id + '_' + file.name.replace(/[^\w.]/g, '_'));
        submit.disabled = true; box.dataset.uploading = '1';
    function done() { delete box.dataset.uploading; submit.disabled = false; submit.textContent = 'Submit for Admin Approval'; }
    P.__premierUpload(user, id, ref, new P.Blob([file], { type: file.type }), own({ contentType: file.type }), function (pc) { submit.textContent = pc < 100 ? 'Uploading ' + pc + '%' : 'Processing video, keep this page open…'; })
      .then(function (saved) {
        submit.textContent = 'Saving details…';
        P.__premierSave(user, { movie: movie, file: saved })
          .then(function () { $('producerForm').reset(); togglePriceInput(); showToast('Submitted for approval.'); refresh(); }).catch(fail).then(done);
      }, function (err) { done(); fail(err); });
  };
  updateMovieStatus = function (id, status) {
    if (!admin) return;
    showToast(status === 'approved' ? 'Approving…' : 'Rejecting…');
    P.__premierReview(user, id, own({ status: status })).then(function () { showToast('Movie ' + status + '.'); return refresh(); }).catch(fail);
  };

  P.__premierThumbs($('upVideo'));

  /* sharing: the link opens this film in the app; paid films still ask for rent or a Pass */
  function share(where, m) {
    var link = P.location.origin + '/api/premier/share/' + m.id, text = 'Watch ' + m.title + ' on Empyrean Premier';
    if (where === 'Share') return shareSheet(m, link, text);
    counted(m); copy(link);
  }
  /* share sheet: every app is a real link, so it opens that app in a new tab */
  function shareSheet(m, link, text) {
    var u = encodeURIComponent(link), t = encodeURIComponent(text);
    var shade = document.createElement('div'); shade.id = 'shareSheet';
    shade.style.cssText = 'position:fixed;inset:0;z-index:200;background:rgba(0,0,0,.7);display:flex;align-items:flex-end;justify-content:center';
    var sheet = document.createElement('div');
    sheet.style.cssText = 'width:100%;max-width:480px;max-height:100%;overflow-y:auto;box-sizing:border-box;background:#17171b;color:#fff;border-radius:24px 24px 0 0;padding:20px 20px 28px';
    sheet.innerHTML = '<div style="display:flex;justify-content:space-between;align-items:center"><b style="font-size:19px">Share film</b><button type="button" data-shut aria-label="Close" style="width:44px;height:44px;border-radius:50%;border:0;background:#24242b;color:#fff">' + ic('close') + '</button></div><p data-name style="margin:8px 0 16px;color:#cbd5e1"></p><div data-grid style="display:grid;grid-template-columns:repeat(4,1fr);gap:16px 6px"></div><p data-link style="margin-top:16px;font-size:12px;color:#a7a7b0;word-break:break-all"></p>';
    sheet.querySelector('[data-name]').textContent = m.title; sheet.querySelector('[data-link]').textContent = link;
    var apps = [['WhatsApp', 'chat', 'https://wa.me/?text=' + t + '%20' + u], ['Facebook', 'people', 'https://www.facebook.com/sharer/sharer.php?u=' + u],
      ['X', 'post', 'https://twitter.com/intent/tweet?text=' + t + '&url=' + u], ['Telegram', 'send', 'https://t.me/share/url?url=' + u + '&text=' + t],
      ['Email', 'mail', 'mailto:?subject=' + t + '&body=' + u], ['Messages', 'msg', 'sms:?&body=' + t + '%20' + u], ['Copy link', 'link', '']];
    if (P.navigator.share) apps.push(['More', 'more', null]);
    apps.forEach(function (a) {
      var b = document.createElement(a[2] ? 'a' : 'button');
      if (a[2]) { b.href = a[2]; b.target = /^http/.test(a[2]) ? '_blank' : '_top'; b.rel = 'noopener'; } else b.type = 'button';
      b.style.cssText = 'display:flex;flex-direction:column;align-items:center;gap:8px;border:0;background:none;color:#fff;font-size:12px;text-decoration:none;padding:0';
      b.innerHTML = '<span style="width:56px;height:56px;border-radius:50%;background:#24242b;border:1px solid #3a3a43;display:flex;align-items:center;justify-content:center">' + ic(a[1]) + '</span>' + a[0];
      b.onclick = function () {
        counted(m);
        setTimeout(function () { shade.remove(); }, 0); /* after the link has opened */
        if (a[2] === '') copy(link);
        if (a[2] === null) P.navigator.share({ title: m.title, text: text, url: link }).catch(function () {});
      };
      sheet.querySelector('[data-grid]').appendChild(b);
    });
    shade.appendChild(sheet); document.body.appendChild(shade);
    shade.onclick = function (e) { if (e.target === shade) shade.remove(); };
    sheet.querySelector('[data-shut]').onclick = function () { shade.remove(); };
  }
  function counted(m) { api('/api/premier/stats/' + m.id + '/share', {}).then(paint).catch(function () {}); }
  function copy(link) { return P.navigator.clipboard ? P.navigator.clipboard.writeText(link).then(function () { showToast('Link copied.'); }, function () { showToast(link); }) : showToast(link); }
  function shareRow(get) {
    var row = document.createElement('div');
    row.className = 'emp-share'; row.style.cssText = 'display:flex;gap:8px;margin-top:10px';
    ['Share', 'Copy link'].forEach(function (w) {
      var b = document.createElement('button'); b.type = 'button'; b.innerHTML = ic(w === 'Share' ? 'share' : 'link') + ' ' + w;
      b.style.cssText = 'flex:1;min-height:40px;border-radius:10px;border:1px solid #3a3a44;background:none;color:#fff;font-size:12px;font-weight:600';
      b.onclick = function (e) { e.stopPropagation(); var m = get(); if (m && m.status === 'approved') share(w, m); else showToast('This film can be shared once it is published.'); };
      row.appendChild(b);
    });
    return row;
  }
  var showing = null;
  $('playerDesc').insertAdjacentElement('afterend', shareRow(function () { return showing; }));
  if ($('rentModal').firstElementChild) $('rentModal').firstElementChild.appendChild(shareRow(function () { return pendingRentMovie; }));
  var listed = renderProducer;
  renderProducer = function () {
    listed();
    var mine = movies.filter(function (m) { return m.uid === uid; });
    Array.prototype.forEach.call($('producerSubmissionsList').children, function (el, i) {
      var m = mine[i]; if (!m || m.status !== 'approved') return;
      var row = shareRow(function () { return m; }); row.style.width = '100%'; el.style.flexWrap = 'wrap'; el.appendChild(row);
    });
  };

  var openModal = openPlayerModal, shut = closePlayerModal;
  function dropVideo() { var x = $('liveVideo'); if (x) { x.pause(); x.remove(); } var t = $('tapSound'); if (t) t.remove(); }
  function startMovie(x) {
    x.play().catch(function () {
      if (!x.isConnected) return;
      x.muted = true; /* phones often refuse sound without a fresh tap */
      x.play().then(function () {
        if (!x.isConnected || $('tapSound')) return;
        var t = document.createElement('button'); t.id = 'tapSound'; t.type = 'button'; t.innerHTML = ic('mute') + ' Tap for sound';
        t.style.cssText = 'position:absolute;top:12px;left:12px;z-index:16;min-height:44px;padding:0 16px;border:0;border-radius:22px;background:#fff;color:#000;font-weight:700';
        t.onclick = function () { x.muted = false; t.remove(); };
        x.parentNode.appendChild(t);
        x.onvolumechange = function () { if (!x.muted) t.remove(); };
      }).catch(function () {});
    });
  }
  openPlayerModal = function (m, skipAd) {
    showing = m; dropVideo(); openModal(m, skipAd);
    var turn = ++playing;
    api('/api/premier/video/' + m.id).then(function (j) {
      if (turn !== playing) return;
      var x = document.createElement('video');
      x.id = 'liveVideo'; x.setAttribute('controlsList', 'nofullscreen'); /* our Full screen keeps the swipe */ x.autoplay = false; x.src = j.url; x.controls = true; x.playsInline = true;
      x.onplaying = function () { (P.__premierSeen = P.__premierSeen || {})[m.id] = true; }; /* P: the gate lives in the main app, not this frame */
      x.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:contain;z-index:15;background:#000';
      $('adOverlay').parentNode.appendChild(x);
      if ($('adOverlay').classList.contains('hidden')) startMovie(x);
    }).catch(function (e) { showToast(e.message); });
  };
  toggleSimPlay = function () { var x = $('liveVideo'); if (x) startMovie(x); };
  closePlayerModal = function () { playing++; dropVideo(); shut(); };

  /* views, likes, shares and "streaming now" under the player */
  var bar = document.createElement('div');
  bar.innerHTML = '<p id="stLine" style="font-size:13px;color:#cbd5e1;margin-top:8px"></p><button type="button" id="stLike" style="margin-top:8px;min-height:44px;padding:0 24px;border:0;border-radius:10px;background:#c80812;color:#fff;font-weight:700"> Like</button>';
  $('playerDesc').insertAdjacentElement('afterend', bar);
  var current = null;
  function paint(j) {
    if (!j || !current) return;
    current.liked = j.liked; current.likes = j.likes;
    $('stLine').textContent = j.watching + ' streaming now · ' + j.views + ' views · ' + j.shares + ' shares';
    $('stLike').innerHTML = ic('heart', j.liked) + (j.liked ? ' Liked ' : ' Like ') + Number(j.likes);
  }
  function stats(extra, body) {
    var m = current; if (!m || m.status !== 'approved') return;
    api('/api/premier/stats/' + m.id + extra, body).then(function (j) { if (current && current.id === m.id) paint(j); })
      .catch(function (e) { if (extra === '/like') showToast(e.message); });
  }
  $('stLike').onclick = function () { if (current) stats('/like', { on: !current.liked }); };
  var opened = openPlayerModal;
  openPlayerModal = function (m, skipAd) {
    current = { id: m.id, status: m.status }; $('stLine').textContent = ''; $('stLike').innerHTML = ic('heart') + ' Like';
    bar.style.display = m.status === 'approved' ? '' : 'none';
    opened(m, skipAd); stats('');
  };
  var beat = setInterval(function () {
    var x = $('liveVideo');
    if (x && !x.paused && !x.ended) stats('/ping', {});
  }, 15000);
  var first = null; /* a ping as playback starts, so the 30 seconds begin at once */
  document.addEventListener('playing', function (e) { if (e.target.id === 'liveVideo' && first !== e.target) { first = e.target; stats('/ping', {}); } }, true);
  var shutStats = closePlayerModal;
  closePlayerModal = function () { current = null; shutStats(); };
  window.addEventListener('pagehide', function () { clearInterval(beat); });

  /* producer analytics, above the list of films */
  var panel = document.createElement('div'), range = '30 days', films = null, asked = 0;
  panel.style.cssText = 'background:#17161b;color:#fff;border-radius:14px;padding:16px;margin-bottom:16px';
  $('producerSubmissionsList').insertAdjacentElement('beforebegin', panel);
  function el(tag, text, css, to) { var n = document.createElement(tag); n.textContent = text; n.style.cssText = css || ''; (to || panel).appendChild(n); return n; }
  var BTN = 'min-height:40px;padding:0 14px;margin:8px 8px 0 0;border-radius:10px;border:1px solid #555;color:#fff;background:';
  function draw() {
    panel.textContent = '';
    el('h3', 'Analytics', 'font-weight:800;font-size:18px');
    ['7 days', '30 days', 'All time'].forEach(function (r) { el('button', r, BTN + (r === range ? '#c80812' : 'none')).onclick = function () { range = r; draw(); }; });
    if (!films.length) el('p', 'Upload a film to see its figures here.', 'margin-top:10px');
    films.forEach(function (f) {
      var r = f.ranges[range], p = f.projection;
      el('h4', f.title, 'font-weight:700;margin-top:14px');
      el('p', 'Your earnings (70% of rentals): ' + formatNaira(r.earnings), 'color:#e8c35e;font-weight:700');
      el('p', f.watching + ' streaming now · ' + r.views + ' views · ' + r.likes + ' likes · ' + r.shares + ' shares', 'font-size:13px');
      el('p', p ? 'Estimated totals in 4 weeks: ' + p.views + ' views, ' + p.likes + ' likes, ' + p.shares + ' shares' : 'Projection: needs a week of data.', 'font-size:13px;color:#4ade80');
    });
    el('button', 'Create media link', BTN + '#1B2B8B').onclick = function () {
      api('/api/premier/media-link', {}).then(function (j) {
        var link = P.location.origin + j.path;
        var old = $('mediaLinkBox'); if (old) old.remove();
        var box = el('div', '', 'margin-top:12px;padding:14px;border:1px solid #6e5a24;border-radius:14px;background:#0d0d10'); box.id = 'mediaLinkBox';
        el('p', '● Media link active · works for 7 days', 'color:#34d399;font-size:13px;font-weight:700', box);
        el('p', link, 'margin:10px 0;padding:12px;border:1px dashed #555;border-radius:10px;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;user-select:all', box);
        var copy = el('button', 'Copy link', BTN + '#d4af37;color:#111', box);
        copy.onclick = function () {
          var no = function () { showToast('Press and hold the link to copy it.'); };
          if (!P.navigator.clipboard) return no();
          P.navigator.clipboard.writeText(link).then(function () { copy.textContent = 'Copied ✓'; }, no);
        };
        if (P.navigator.share) el('button', 'Share link', BTN + '#1B2B8B', box).onclick = function () { P.navigator.share({ title: 'Empyrean Premier media link', url: link }).catch(function () {}); };
      }).catch(fail);
    };
    el('button', 'Turn off media link', BTN + 'none').onclick = function () { api('/api/premier/media-link', { off: true }).then(function () { showToast('Media link turned off.'); }).catch(fail); };
  }
  var listedStats = renderProducer;
  renderProducer = function () {
    listedStats();
    if (!uid || Date.now() - asked < 30000) return;
    asked = Date.now();
    api('/api/premier/analytics').then(function (j) { films = j.films; draw(); }).catch(function (e) { asked = 0; console.error('[premier]', e); });
  };
  var roleWas = switchRole;
  switchRole = function (role) { roleWas(role); if (role === 'producer') renderProducer(); };

  /* messages at the top, where the app's bottom bar cannot cover them */
  $('toast').style.cssText = 'top:90px;bottom:auto;left:12px;right:12px;z-index:9999';

  /* full screen for everyone watching */
  /* full screen: swipe up for the next film, down for the previous one */
  var feed = null;
  function mk(tag, css, to, text) { var n = document.createElement(tag); n.style.cssText = css; if (text) n.textContent = text; if (tag === 'button') n.type = 'button'; to.appendChild(n); return n; }
  var PILL = 'min-width:48px;min-height:48px;padding:0 16px;border:0;border-radius:24px;background:rgba(0,0,0,.6);color:#fff;font-weight:700;font-size:15px;';
  function mayWatch(m) { return m.tier === 'free' || (m.tier === 'subscription' ? isSubscribed : rentedIds.has(m.id)); }
  function openFeed(start) {
    var list = movies.filter(function (m) { return m.status === 'approved'; });
    var at = list.findIndex(function (m) { return m.id === start.id; });
    if (at < 0) { list = [start]; at = 0; }
    var main = $('liveVideo'), from = main ? main.currentTime : 0, seen = {}, timer = null, turn = 0, video = null, lastPing = 0;
    seen[start.id] = true; /* its ad has already played in the player */
    if (main) main.pause();
    var box = mk('div', 'position:fixed;inset:0;z-index:100;background:#000;color:#fff;overflow:hidden;touch-action:none', document.body);
    var stage = mk('div', 'position:absolute;inset:0', box);
    var back = mk('button', PILL + 'position:absolute;top:14px;left:12px;z-index:3', box, 'Back'); back.innerHTML = ic('back') + ' Back';
    var side = mk('div', 'position:absolute;right:10px;bottom:110px;z-index:3;display:flex;flex-direction:column;gap:10px', box);
    var up = mk('button', PILL, side), like = mk('button', PILL, side), shareBtn = mk('button', PILL, side), sound = mk('button', PILL, side), down = mk('button', PILL, side);
    /* movie screen: no engagement buttons; swipe still changes film */
    up.style.display = like.style.display = shareBtn.style.display = down.style.display = sound.style.display = 'none';
    var PAUSE = '<svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><path d="M7 5h4v14H7zM13 5h4v14h-4z"/></svg>', PLAY = '<svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5l11 7-11 7z"/></svg>';
    var hold = mk('button', PILL + 'position:absolute;left:50%;margin-left:-28px;bottom:44px;width:56px;z-index:3', box); hold.innerHTML = PAUSE; hold.setAttribute('aria-label', 'Play or pause');
    hold.onclick = function () { if (video) { if (video.paused) play(video); else video.pause(); } };
    up.innerHTML = ic('up'); like.innerHTML = ic('heart'); shareBtn.innerHTML = ic('share'); sound.innerHTML = ic('sound'); down.innerHTML = ic('down');
    up.setAttribute('aria-label', 'Previous movie'); down.setAttribute('aria-label', 'Next movie'); like.setAttribute('aria-label', 'Like'); shareBtn.setAttribute('aria-label', 'Share'); sound.setAttribute('aria-label', 'Sound on or off');
    var info = mk('div', 'position:absolute;left:14px;right:80px;bottom:112px;z-index:3;text-shadow:0 1px 4px #000;pointer-events:none', box);
    var title = mk('div', 'font-weight:800;font-size:20px', info), meta = mk('div', 'font-size:13px', info);
    var seek = mk('input', 'position:absolute;left:12px;right:12px;bottom:8px;width:calc(100% - 24px);z-index:3;accent-color:#e50914;height:28px', box);
    seek.type = 'range'; seek.min = 0; seek.max = 1000; seek.value = 0; seek.setAttribute('aria-label', 'Position in the movie');
    function stop() { turn++; clearInterval(timer); if (video) { video.pause(); video.removeAttribute('src'); video.load(); video = null; } stage.textContent = ''; seek.value = 0; }
    function play(v) {
      v.play().catch(function () {
        if (v !== video) return;
        v.muted = true; sound.innerHTML = ic('mute'); sound.style.display = '';
        v.play().then(function () { showToast('Tap the speaker for sound.'); }).catch(function () {});
      });
    }
    function card(text, label, go) {
      var c = mk('div', 'position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;padding:0 70px 0 24px;text-align:center', stage);
      mk('p', 'font-size:18px;font-weight:700', c, text);
      return { box: c, button: label ? mk('button', PILL + 'background:#d4af37;color:#111', c, label) : null, go: go };
    }
    function load(m, time) {
      var mine = turn;
      var wait = card('Loading…');
      api('/api/premier/video/' + m.id).then(function (j) {
        if (mine !== turn) return;
        wait.box.remove();
        var v = video = mk('video', 'width:100%;height:100%;object-fit:contain', stage);
        v.playsInline = true; v.src = j.url; v.onplay = function () { hold.innerHTML = PAUSE; }; v.onpause = function () { hold.innerHTML = PLAY; };
        if (time) v.onloadedmetadata = function () { if (time < v.duration - 1) v.currentTime = time; };
        v.onclick = function () { if (v.paused) play(v); else v.pause(); };
        v.ontimeupdate = function () {
          if (v.duration) seek.value = Math.round(v.currentTime / v.duration * 1000);
          if (!v.paused && Date.now() - lastPing > 15000) { lastPing = Date.now(); api('/api/premier/stats/' + m.id + '/ping', {}).catch(function () {}); }
        };
        v.onplaying = function () { (P.__premierSeen = P.__premierSeen || {})[m.id] = true; };
        v.onended = function () { if (at < list.length - 1) move(1); };
        play(v);
      }).catch(function (e) { if (mine === turn) { wait.box.remove(); card('Could not load this movie. ' + e.message, 'Try again').button.onclick = function () { stop(); load(m, time); }; } });
    }
    function ad(m) {
      var left = 20, c = card('Sponsored: enjoy uninterrupted movies with Premier Pass', 'Skip in 8s');
      var count = mk('p', 'font-size:14px;color:#cbd5e1', c.box, 'Your movie starts in 20 seconds');
      var done = function () { clearInterval(timer); seen[m.id] = true; c.box.remove(); load(m); };
      c.button.disabled = true;
      c.button.onclick = done;
      timer = setInterval(function () {
        left -= 1;
        if (left <= 0) return done();
        count.textContent = 'Your movie starts in ' + left + ' seconds';
        c.button.disabled = left > 12;
        c.button.textContent = left > 12 ? 'Skip in ' + (left - 12) + 's' : 'Skip ad';
      }, 1000);
    }
    function show(time) {
      stop(); lastPing = 0;
      var m = list[at];
      title.textContent = m.title;
      meta.textContent = m.producer + ' · ' + m.genre + ' · ' + (at + 1) + ' of ' + list.length;
      like.innerHTML = ic('heart'); like.dataset.on = '';
      up.style.visibility = at > 0 ? '' : 'hidden'; down.style.visibility = at < list.length - 1 ? '' : 'hidden';
      api('/api/premier/stats/' + m.id).then(function (j) { if (list[at] === m) { like.innerHTML = ic('heart', j.liked) + ' ' + Number(j.likes); like.dataset.on = j.liked ? '1' : ''; } }).catch(function () {});
      if (!mayWatch(m)) card(m.tier === 'tvod' ? 'Rent this movie to watch it.' : 'This movie needs a Premier Pass.', 'Unlock').button.onclick = function () { close(); closePlayerModal(); handleMovieClick(m.id); };
      else if (m.tier === 'free' && !isSubscribed && !seen[m.id]) ad(m);
      else load(m, time);
    }
    function move(step) { if (at + step < 0 || at + step >= list.length) return showToast(step > 0 ? 'That is the last movie.' : 'That is the first movie.'); at += step; show(); }
    function keys(e) { if (e.key === 'ArrowDown') move(1); else if (e.key === 'ArrowUp') move(-1); else if (e.key === 'Escape') close(); }
    function left() { if (!document.fullscreenElement && box.dataset.full) close(); }
    function close() {
      if (!box.isConnected) return;
      stop(); box.remove(); feed = null;
      document.removeEventListener('keydown', keys); document.removeEventListener('fullscreenchange', left);
      if (document.fullscreenElement) document.exitFullscreen().catch(function () {});
    }
    var y = null;
    box.addEventListener('touchstart', function (e) { y = e.target === seek ? null : e.touches[0].clientY; }, { passive: true });
    box.addEventListener('touchend', function (e) { if (y === null) return; var d = y - e.changedTouches[0].clientY; y = null; if (Math.abs(d) > 60) { e.preventDefault(); move(d > 0 ? 1 : -1); } });
    back.onclick = close; up.onclick = function () { move(-1); }; down.onclick = function () { move(1); };
    sound.onclick = function () { if (video) { video.muted = !video.muted; sound.innerHTML = ic(video.muted ? 'mute' : 'sound'); } };
    seek.oninput = function () { if (video && video.duration) video.currentTime = seek.value / 1000 * video.duration; };
    like.onclick = function () { var m = list[at]; api('/api/premier/stats/' + m.id + '/like', { on: !like.dataset.on }).then(function (j) { if (list[at] === m) { like.innerHTML = ic('heart', j.liked) + ' ' + Number(j.likes); like.dataset.on = j.liked ? '1' : ''; } }).catch(function (e) { showToast(e.message); }); };
    shareBtn.onclick = function () { share('Share', list[at]); };
    document.addEventListener('keydown', keys); document.addEventListener('fullscreenchange', left);
    feed = { close: close };
    var root = document.documentElement; /* the whole page, so messages and the share list still show */
    if (root.requestFullscreen) root.requestFullscreen().then(function () { box.dataset.full = '1'; }).catch(function () {});
    show(from);
  }
  var shutFeed = closePlayerModal;
  closePlayerModal = function () { if (feed) feed.close(); shutFeed(); };

  var fs = document.createElement('button'); fs.type = 'button'; fs.innerHTML = ic('full') + ' Full screen';
  fs.style.cssText = 'margin:8px 8px 0 0;min-height:44px;padding:0 20px;border:1px solid #555;border-radius:10px;background:#000;color:#fff;font-weight:700';
  fs.onclick = function () {
    if (!showing) return;
    if (!$('liveVideo')) return showToast('The video is still loading.');
    if (!$('adOverlay').classList.contains('hidden')) return showToast('Full screen opens after the ad.');
    openFeed(showing);
  };
  $('playerDesc').insertAdjacentElement('afterend', fs);

  /* scrolling: player reaches its last button; film rows swipe sideways */
  var fix = document.createElement('style');
  fix.textContent = '#playerModal:not(.hidden){display:block!important;overflow-y:auto!important;overscroll-behavior:contain;touch-action:pan-y;padding-bottom:96px!important}#playerModal>div{margin:0 auto!important}' +
    '#catalogContainer section>div.flex{flex-wrap:nowrap!important;overflow-x:auto!important;touch-action:pan-x pan-y;-webkit-overflow-scrolling:touch;scroll-snap-type:x proximity}#catalogContainer .movie-card{scroll-snap-align:start}';
  document.head.appendChild(fix);

  /* autoplay: the first free film in view plays a short muted preview */
  var clip = null, links = {};
  function stopClip() { if (clip) { clip.pause(); clip.remove(); clip = null; } }
  function preview() {
    var view = P.document.getElementById('premier-view'), saver = P.navigator.connection && P.navigator.connection.saveData;
    var busy = saver || P.document.hidden || !view || !view.classList.contains('open') || currentRole !== 'viewer' ||
      !$('playerModal').classList.contains('hidden') || document.getElementById('shareSheet');
    var found = null, film = null;
    if (!busy) Array.prototype.some.call(document.querySelectorAll('#catalogContainer .movie-card'), function (c) {
      var r = c.getBoundingClientRect(), id = Number(((c.getAttribute('onclick') || '').match(/\d+/) || [])[0]);
      var m = movies.find(function (x) { return x.id === id; });
      if (!m || m.tier !== 'free' || !r.width || r.top < 0 || r.bottom > innerHeight || r.left < -r.width * 0.3 || r.right > innerWidth + r.width * 0.3) return false;
      found = c; film = m; return true;
    });
    if (!found) return stopClip();
    var frame = found.firstElementChild;
    if (clip && clip.parentNode === frame) return;
    stopClip();
    var v = clip = document.createElement('video');
    v.muted = true; v.playsInline = true;
    v.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:cover;pointer-events:none';
    v.ontimeupdate = function () { if (v.currentTime > 12) v.currentTime = 0; };
    v.onended = function () { v.play().catch(function () {}); };
    frame.insertBefore(v, frame.children[1] || null); /* under the FREE badge */
    links[film.id] = links[film.id] || api('/api/premier/video/' + film.id);
    links[film.id].then(function (j) { if (clip === v) { v.src = j.url; v.play().catch(function () {}); } }).catch(function () { delete links[film.id]; });
  }
  var peek = setInterval(preview, 700);
  stops.push(function () { clearInterval(peek); stopClip(); });

  /* producer screen: log in, sign up, wait for approval, then upload */
  var view = $('view-producer'), gate = document.createElement('div'), member = user && !user.isAnonymous;
  gate.id = 'prodGate'; gate.style.cssText = 'max-width:480px;margin:0 auto;padding:24px 16px;color:#fff';
  view.appendChild(gate);
  var gateCss = document.createElement('style'); gateCss.textContent = '#view-producer.gated>*:not(#prodGate){display:none!important}#view-producer:not(.gated)>#prodGate{display:none}'; document.head.appendChild(gateCss);
  view.classList.add('gated');
  var GB = 'display:block;width:100%;min-height:48px;margin-top:12px;border:0;border-radius:12px;font-weight:700;';
  function screen(title, text) { gate.textContent = ''; el('h2', title, 'font-size:24px;font-weight:800', gate); el('p', text, 'margin-top:8px;color:#cbd5e1', gate); }
  /* Producers log in and sign up here, inside Premier, never in the site's own pop-up. */
  var INPUT = 'display:block;width:100%;box-sizing:border-box;min-height:48px;margin-top:4px;padding:0 12px;border-radius:10px;border:1px solid #555;background:#17161b;color:#fff;font-size:16px';
  function field(label, type, fill) {
    var l = el('label', label, 'display:block;margin-top:12px;font-size:13px', gate), i = el('input', '', INPUT, l);
    i.type = type; if (fill) i.autocomplete = fill;
    if (type === 'password') {
      var eye = el('button', 'Show password', 'min-height:44px;border:0;background:none;color:#e8c35e;font-size:14px', gate);
      eye.type = 'button';
      eye.onclick = function () { var hidden = i.type === 'password'; i.type = hidden ? 'text' : 'password'; eye.textContent = hidden ? 'Hide password' : 'Show password'; };
    }
    return i;
  }
  function link(text, go) { el('button', text, GB + 'background:none;color:#e8c35e', gate).onclick = go; }
  /* Producer accounts are kept apart from site accounts: name@mail.com signs in as name+premier@mail.com */
  function producerEmail(mail) {
    var p = mail.trim().toLowerCase().split('@');
    return p[0] + (p[0].indexOf('+') < 0 ? '+premier' : '.premier') + '@' + p[1];
  }
  function validEmail(mail) { return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(mail.trim()); }
  function problem(e) {
    var c = e && e.code;
    if (c === 'auth/email-already-in-use') return 'That email already has a producer account. Use Producer log in.';
    if (c === 'auth/wrong-password' || c === 'auth/user-not-found' || c === 'auth/invalid-credential' || c === 'auth/invalid-login-credentials') return 'Wrong email or password.';
    if (c === 'auth/invalid-email') return 'Enter a valid email address.';
    if (c === 'auth/weak-password') return 'Use a stronger password (at least 8 characters).';
    if (c === 'auth/network-request-failed') return 'Network problem. Check your connection and try again.';
    return (e && e.message) || 'Something went wrong. Try again.';
  }
  /* wait for the app to finish signing in, then reload Premier on the producer screen */
  function reopen(after) {
    var tries = 0;
    (function wait() {
      if (P.isGuest !== false && tries++ < 32) return P.setTimeout(wait, 250);
      P.setTimeout(function () {
        Promise.resolve(after && after()).catch(function (e) { console.error('[premier]', e); }).then(function () {
          P.__premierRole = 'producer';
          var v = P.document.getElementById('premier-view'), open = P.__premierOpen;
          if (v) v.remove();
          open();
        });
      }, 1500);
    })();
  }
  function loginForm() {
    screen('Producer log in', 'Log in to manage your films and earnings.');
    var email = field('Email', 'email', 'email'), pass = field('Password', 'password', 'current-password');
    var send = el('button', 'Log in to producer account', GB + 'background:#c80812;color:#fff', gate);
    send.onclick = function () {
      if (!validEmail(email.value) || !pass.value) return showToast('Enter your email and password.');
      send.disabled = true; send.textContent = 'Logging in…'; P.__premierAuthUntil = Date.now() + 20000;
      P.fbAuth.signInWithEmailAndPassword(producerEmail(email.value), pass.value)
        /* producers who applied earlier with a site account */
        .catch(function () { return P.fbAuth.signInWithEmailAndPassword(email.value.trim(), pass.value); }).then(function () { reopen(); })
        .catch(function (e) { P.__premierAuthUntil = 0; send.disabled = false; send.textContent = 'Log in to producer account'; showToast(problem(e)); });
    };
    link('Forgot password?', function () {
      if (!validEmail(email.value)) return showToast('Type your email first.');
      P.fbAuth.sendPasswordResetEmail(producerEmail(email.value)).then(function () { showToast('Reset link sent. Check your email.'); }).catch(function (e) { showToast(problem(e)); });
    });
    link('New producer? Sign up', signupForm);
    link('Back', check);
  }
  function signupForm() {
    screen('Producer sign up', 'Create your producer account. An admin will review your application.');
    var name = field('Full name', 'text', 'name'), studio = field('Studio or production name', 'text', 'organization'),
      phone = field('Phone number', 'tel', 'tel'), about = field('About your films', 'text'),
      email = field('Email', 'email', 'email'), pass = field('Password (at least 8 characters)', 'password', 'new-password');
    var agree = el('label', '', 'display:flex;gap:10px;align-items:center;margin-top:12px;min-height:44px;font-size:14px', gate);
    var tick = el('input', '', 'width:22px;height:22px', agree); tick.type = 'checkbox'; el('span', 'I own these films (including their music) or am authorised to distribute them, and I accept the Producer Terms', '', agree); /* was 'I own the rights to the films I upload' */
    var terms = el('a', 'Read the Producer Terms', 'display:block;margin-top:6px;min-height:44px;color:#e8c35e;text-decoration:underline', gate); terms.href = '/producer-terms'; terms.target = '_blank'; terms.rel = 'noopener';
    var send = el('button', 'Create producer account', GB + 'background:#e8c35e;color:#111', gate);
    send.onclick = function () {
      var n = name.value.trim(), mail = email.value.trim().toLowerCase();
      if (!n || !studio.value.trim() || !phone.value.trim() || !validEmail(mail)) return showToast('Fill in your name, studio, phone and email.');
      if (pass.value.length < 8) return showToast('Password needs at least 8 characters.');
      if (!tick.checked) return showToast('Please confirm your rights and accept the Producer Terms.');
      var form = { name: n, studio: studio.value, phone: phone.value, about: about.value, rights: true };
      send.disabled = true; send.textContent = 'Creating account…'; P.__premierAuthUntil = Date.now() + 30000;
      P.fbAuth.createUserWithEmailAndPassword(producerEmail(mail), pass.value).then(function (c) {
        user = c.user; uid = user.uid;
        return api('/api/premier/producer', form).catch(function (e) { showToast(e.message); }).then(function () {
          reopen(function () {
            return db.collection('users').doc(uid).set(own({ id: uid, email: mail, fullName: n, phone: form.phone }), own({ merge: true }));
          });
        });
      }).catch(function (e) { P.__premierAuthUntil = 0; send.disabled = false; send.textContent = 'Create producer account'; showToast(problem(e)); });
    };
    link('Already a producer? Log in', loginForm);
    link('Back', check);
  }
  function form() {
    screen('Producer sign up', 'Using your Empyrean account. An admin will review your application.');
    var box = {};
    [['name', 'Full name'], ['studio', 'Studio or production name'], ['phone', 'Phone number'], ['about', 'About your films']].forEach(function (f) {
      var label = el('label', f[1], 'display:block;margin-top:12px;font-size:13px', gate);
      box[f[0]] = el('input', '', 'display:block;width:100%;min-height:44px;padding:0 12px;border-radius:10px;border:1px solid #555;background:#17161b;color:#fff', label);
    });
    var agree = el('label', '', 'display:flex;gap:10px;align-items:center;margin-top:12px;min-height:44px;font-size:14px', gate);
    var tick = el('input', '', 'width:22px;height:22px', agree); tick.type = 'checkbox'; el('span', 'I own these films (including their music) or am authorised to distribute them, and I accept the Producer Terms', '', agree); /* was 'I own the rights to the films I upload' */
    var terms = el('a', 'Read the Producer Terms', 'display:block;margin-top:6px;min-height:44px;color:#e8c35e;text-decoration:underline', gate); terms.href = '/producer-terms'; terms.target = '_blank'; terms.rel = 'noopener';
    var send = el('button', 'Submit application', GB + 'background:#c80812;color:#fff', gate);
    send.onclick = function () {
      send.disabled = true;
      api('/api/premier/producer', { name: box.name.value, studio: box.studio.value, phone: box.phone.value, about: box.about.value, rights: tick.checked })
        .then(function (j) { show(j.status); }).catch(function (e) { send.disabled = false; showToast(e.message); });
    };
  }
  function show(status) {
    if (status === 'approved') return view.classList.remove('gated');
    view.classList.add('gated');
    if (status === 'pending') return screen('Application sent', 'Waiting for admin approval. Uploading unlocks once you are approved.');
    screen('Become a Premier producer', status === 'rejected' ? 'Your last application was not approved. You can apply again.' : 'Upload your films, track views and earn 70% of rentals.');
    el('button', 'Sign up as producer', GB + 'background:#e8c35e;color:#111', gate).onclick = form;
  }
  function start() {
    screen('Become a Premier producer', 'Producer log in and sign up to upload movies. You can keep watching without an account.');
    el('button', 'Producer log in', GB + 'background:#c80812;color:#fff', gate).onclick = loginForm;
    el('button', 'Producer sign up', GB + 'background:#e8c35e;color:#111', gate).onclick = signupForm;
  }
  function check() {
    if (!member) return start();
    var producer = /[+.]premier@/.test(user.email || '');
    screen('Producer', 'Checking your account…');
    api('/api/premier/producer').then(function (j) {
      if (!producer && (!j.status || j.status === 'none')) return start();
      show(j.status);
    }).catch(function (e) {
      if (!producer) return start();
      screen('Could not check your account', e.message);
      el('button', 'Try again', GB + 'background:#c80812;color:#fff', gate).onclick = check;
    });
  }
  check();
  if (P.__premierRole === 'producer') { P.__premierRole = null; switchRole('producer'); }
  if (admin && user) { var apps = document.createElement('div'); $('view-admin').insertBefore(apps, $('view-admin').firstChild); P.__premierApplications(apps, user); }

  var st = document.createElement('style'); st.textContent = (admin ? '' : '#roleBtn-admin,button[onclick="switchRole(\'admin\')"]{display:none!important}') +
    '@media(max-width:480px){header a span.tracking-tight{font-size:13px!important;white-space:nowrap}header a{gap:6px!important}}'; document.head.appendChild(st);
  if ($('subToggleBtn')) $('subToggleBtn').remove();
  updateSubUI = function () {};
  merge();
};

/* Premier movies in the Admin Control Panel: upload, then approve. Every upload starts as "pending". */
(function () {
  var stop = null, forUid = null, movies = [], view = 'pending', notes = {}, players = {};
  function $(id) { return document.getElementById(id); }
  function isAdmin() { return !!(window.isAdmin || (window.EmpState && window.EmpState.isAdmin)); }
  function user() { return window.fbAuth && window.fbAuth.currentUser; }
  function esc(t) { return String(t == null ? '' : t).replace(/[&<>"']/g, function (c) { return '&#' + c.charCodeAt(0) + ';'; }); }
  function say(t) { var s = $('pm-status'); if (s) s.textContent = t; }
  function failed(e) { console.error('[premier admin]', e); say('Could not complete that: ' + (e.code || e.message)); }

  var FIELD = 'width:100%;box-sizing:border-box;padding:10px 12px;border:1.5px solid #d8dce6;border-radius:10px;background:#fff;color:#1a2340;font-size:14px';
  var BTN = 'padding:8px 14px;border:0;border-radius:10px;font-weight:700;cursor:pointer;color:#fff;';
  function input(id, label, extra) { return '<label style="display:block;font-weight:600;font-size:13px">' + label + '<input id="' + id + '" style="' + FIELD + '" ' + (extra || '') + '></label>'; }
  function select(id, label, options) { return '<label style="display:block;font-weight:600;font-size:13px">' + label + '<select id="' + id + '" style="' + FIELD + '">' + options + '</select></label>'; }

  function build() {
    var box = $('admin-movies-tab');
    if (!box || box.firstElementChild) return;
    box.innerHTML =
      '<p id="pm-status" role="status" style="font-weight:600"></p><div id="pm-filter" style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px"></div><div id="pm-list">Loading movies…</div>' +
      '<details style="margin-top:16px"><summary style="cursor:pointer;font-weight:700;padding:12px 0">Upload a movie as admin</summary>' +
      '<form id="pm-form" style="display:grid;gap:10px;background:#fff;color:#1a2340;padding:16px;border-radius:14px;margin-bottom:16px">' +
      '<h3 style="margin:0">Upload a movie</h3>' +
      input('pm-title', 'Title', 'required') + input('pm-producer', 'Producer or studio', 'required') +
      input('pm-genre', 'Genre', 'required') + input('pm-year', 'Release year', 'type="number" value="' + new Date().getFullYear() + '"') +
      select('pm-tier', 'How viewers watch it', '<option value="free">Free with ads</option><option value="subscription">Premier Pass</option><option value="tvod">Pay-per-view rental</option>') +
      input('pm-price', 'Rental price (₦, rentals only)', 'type="number" min="100" value="1500"') +
      input('pm-poster', 'Poster image link (https, optional)', 'type="url"') +
      '<label style="font-weight:600;font-size:13px">Description<textarea id="pm-desc" rows="3" required style="' + FIELD + '"></textarea></label>' +
      input('pm-file', 'Movie file (MP4 or WebM)', 'type="file" accept="video/mp4,video/webm" required') +
      '<video id="pm-local" controls playsinline hidden style="width:100%;border-radius:10px;background:#000"></video>' +
      '<label style="font-weight:600;font-size:13px"><input id="pm-now" type="checkbox"> Publish immediately after upload</label>' +
      '<button id="pm-submit" type="submit" style="' + BTN + 'background:#1B2B8B">Upload movie</button>' +
      '</form></details>';
    box.insertAdjacentHTML('beforeend', '<div style="margin-top:16px"><button type="button" id="pm-pay-load" style="' + BTN + 'min-height:44px;background:#1B2B8B">Show producer payouts due</button><div id="pm-pay"></div></div>');
    $('pm-pay-load').onclick = payouts;
    $('pm-form').addEventListener('submit', upload);
    window.__premierThumbs($('pm-file'));
    /* watch the chosen file before uploading it */
    $('pm-file').addEventListener('change', function () {
      var v = $('pm-local'), f = this.files[0];
      if (v.src) URL.revokeObjectURL(v.src);
      v.hidden = !f;
      if (f) v.src = URL.createObjectURL(f); else v.removeAttribute('src');
    });
    $('pm-form').addEventListener('reset', function () { var v = $('pm-local'); v.hidden = true; v.removeAttribute('src'); });
  }

  function payouts() {
    var out = $('pm-pay'), u = user(); if (!u) return say('Sign in with an admin account.');
    out.textContent = 'Loading…';
    window.__premierCall(u, '/api/admin/premier-payouts').then(function (j) {
      out.innerHTML = '<p style="font-size:13px">Premier Pass share to producers: ' + (j.passShare ? esc(j.passShare) + '%' : 'not set (PREMIER_PASS_SHARE)') + '</p>' + (j.list.map(function (p) {
        return '<div style="background:#fff;color:#1a2340;border-radius:12px;padding:12px;margin-top:8px;font-size:13px"><strong>' + esc(p.producer) + '</strong><div>Balance: ₦' + esc(p.amount) + '</div><div>' +
          (p.account ? esc(p.account) : 'No bank account yet') + '</div>' + (p.note ? '<div>' + esc(p.note) + '</div>' : '') +
          (p.ready ? '<button type="button" data-pay="' + esc(p.uid) + '" style="' + BTN + 'min-height:44px;background:#15803d">Approve and pay</button>' : '') + '</div>';
      }).join('') || '<p>No payouts due.</p>');
      out.onclick = function (e) {
        var btn = e.target.closest('button[data-pay]'); if (!btn) return;
        if (!btn.dataset.sure) { btn.dataset.sure = '1'; btn.textContent = 'Tap again to confirm'; return; }
        btn.disabled = true;
        window.__premierCall(u, '/api/admin/premier-payouts/' + btn.dataset.pay, {}).then(function () { say('Done.'); payouts(); }).catch(function (err) { say(err.message); payouts(); });
      };
    }).catch(function (e) { out.textContent = e.message; });
  }

  function row(m) {
    var b = function (a, text, color) { return '<button type="button" data-a="' + a + '" data-id="' + esc(m.id) + '" style="' + BTN + 'background:' + color + '">' + text + '</button>'; };
    return '<div style="background:#fff;color:#1a2340;border-radius:12px;padding:12px;margin-bottom:8px">' +
      '<strong>' + esc(m.title) + '</strong><div style="font-size:13px;opacity:.75">' + esc(m.producer) + ', ' + esc(m.genre) + ', ' +
      (m.tier === 'tvod' ? 'rental ₦' + esc(m.price) : m.tier === 'subscription' ? 'Premier Pass' : 'free') + '</div>' +
      '<p style="font-size:13px;margin:6px 0">' + esc(m.desc) + '</p>' +
      (m.status === 'rejected' && m.note ? '<p style="font-size:13px;color:#b91c1c">Reason: ' + esc(m.note) + '</p>' : '') + '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
      b('watch', 'Watch video', '#475569') +
      (m.status !== 'approved' ? b('approved', 'Approve', '#15803d') : '') +
      (m.status !== 'rejected' ? b('ask', m.status === 'approved' ? 'Unpublish' : 'Reject', '#b91c1c') : '') +
      b('delete', 'Delete', '#7f1d1d') +
      '</div><div data-ask="' + esc(m.id) + '"></div><p role="status" data-msg="' + esc(m.id) + '" style="font-size:13px;font-weight:600;margin:8px 0 0">' + esc(notes[m.id] || '') + '</p>' +
      '<div data-player="' + esc(m.id) + '"></div></div>';
  }

  function badge() {
    var tab = document.querySelector('.admin-nav-tab[data-tab="admin-movies-tab"]'); if (!tab) return;
    var n = movies.filter(function (m) { return m.status === 'pending'; }).length;
    var el = $('pm-badge');
    if (!el) { el = document.createElement('span'); el.id = 'pm-badge'; el.style.cssText = 'margin-left:6px;padding:1px 7px;border-radius:99px;background:#b91c1c;color:#fff;font-size:11px'; tab.appendChild(el); }
    el.textContent = n; el.hidden = !n;
  }

  var NAMES = { pending: 'Pending', approved: 'Approved', rejected: 'Rejected', ended: 'Term ended', log: 'Video log' };
  function when(t) { return t ? new Date(Number(t)).toLocaleString() : 'not recorded'; }
  function logRow(m) {
    var color = m.status === 'approved' ? '#15803d' : m.status === 'rejected' ? '#b91c1c' : '#92600a';
    return '<div style="background:#fff;color:#1a2340;border-radius:12px;padding:12px;margin-bottom:8px;font-size:13px">' +
      '<strong style="font-size:14px">' + esc(m.title) + '</strong> <b style="color:' + color + '">' + esc(NAMES[m.status] || m.status) + '</b>' +
      '<div>' + esc(m.producer) + '</div><div>Uploaded: ' + esc(when(m.id)) + '</div>' +
      (m.status === 'pending' ? '' : '<div>Decided: ' + esc(when(m.reviewedAt)) + (m.reviewedBy ? ' by ' + esc(m.reviewedBy) : '') + '</div>') +
      (m.note ? '<div>Reason: ' + esc(m.note) + '</div>' : '') + '</div>';
  }
  function render() {
    badge();
    var list = $('pm-list'); if (!list) return;
    $('pm-filter').innerHTML = Object.keys(NAMES).map(function (k) {
      var n = k === 'log' ? movies.length : movies.filter(function (m) { return m.status === k; }).length;
      return '<button type="button" data-v="' + k + '" aria-pressed="' + (view === k) + '" style="' + BTN + 'min-height:44px;background:' + (view === k ? '#1B2B8B' : '#64748b') + '">' + NAMES[k] + ' (' + n + ')</button>';
    }).join('');
    var items = view === 'log' ? movies : movies.filter(function (m) { return m.status === view; });
    var waiting = movies.filter(function (m) { return m.status === 'pending'; }).length;
    list.innerHTML = items.map(view === 'log' ? logRow : row).join('') || '<p>No movies here.</p>' +
      (waiting && view !== 'pending' ? '<div id="pm-jump"></div>' : '');
    var jump = $('pm-jump');
    if (jump) { var j = $('pm-filter').querySelector('[data-v="pending"]').cloneNode(); j.textContent = 'Review ' + waiting + ' waiting for approval'; j.style.background = '#15803d'; jump.appendChild(j); j.onclick = function () { view = 'pending'; render(); }; }
    /* keep an open video playing when the list refreshes */
    Object.keys(players).forEach(function (id) { var slot = find('player', id); if (slot) slot.appendChild(players[id]); });
  }
  function find(kind, id) { return document.querySelector('#pm-list [data-' + kind + '="' + id + '"]'); }
  function note(id, text) { notes[id] = text; var p = find('msg', id); if (p) p.textContent = text; }

  function load() {
    build();
    var u = user();
    if (!u || !isAdmin() || !window.fbDb) return say('Sign in with an admin account to manage movies.');
    if (stop && forUid === u.uid) return;
    if (stop) stop();
    forUid = u.uid;
    stop = window.fbDb.collection('premier_movies').onSnapshot(function (s) {
      movies = s.docs.map(function (d) { return d.data(); }).sort(function (a, b) { return b.id - a.id; });
      render();
    }, function (e) { stop = null; failed(e); });
  }

  function upload(e) {
    e.preventDefault();
    var u = user(); if (!u || !isAdmin()) return say('Sign in with an admin account to upload.');
    var v = function (i) { return $(i).value.trim(); };
    var file = $('pm-file').files[0], id = Date.now(), tier = v('pm-tier'), button = $('pm-submit');
    if (!file) return say('Choose a movie file.');
    var movie = { id: id, uid: u.uid, title: v('pm-title'), producer: v('pm-producer'), genre: v('pm-genre'),
      year: Number(v('pm-year')) || new Date().getFullYear(), tier: tier, price: tier === 'tvod' ? Number(v('pm-price')) || 1500 : 0,
      desc: v('pm-desc'), status: 'pending', rentals: 0, views: 0,
      poster: $('pm-file').thumb() || v('pm-poster') || 'https://images.unsplash.com/photo-1536440136628-849c177e76a1?w=1200' };
    var ref = window.fbStorage.ref('premier/' + u.uid + '/' + id + '_' + file.name.replace(/[^\w.]/g, '_'));
    function done() { button.disabled = false; }
    button.disabled = true; say('Uploading 0%');
    window.__premierUpload(u, id, ref, file, { contentType: file.type }, function (pc) { say(pc < 100 ? 'Uploading ' + pc + '%' : 'Sent. Saving the movie, keep this page open…'); })
      .then(function (saved) {
        var now = $('pm-now').checked;
        say('Saving details…');
        window.__premierSave(u, { movie: movie, file: saved, publish: now }).then(function () {
          $('pm-form').reset();
          say(now ? 'Uploaded and published.' : 'Uploaded. It is now waiting for approval below.');
        }).catch(failed).then(done);
      }, function (err) { done(); failed(err); });
  }

  function act(e) {
    var btn = e.target.closest('button[data-a]'); if (!btn) return;
    var id = btn.dataset.id, a = btn.dataset.a;
    if (a === 'ask') {
      find('ask', id).innerHTML = '<input placeholder="Reason shown to the producer (optional)" style="' + FIELD + ';margin:8px 0"><button type="button" data-a="rejected" data-id="' + esc(id) + '" style="' + BTN + 'background:#b91c1c">Confirm</button>';
      return;
    }
    if (a === 'delete') {
      if (!btn.dataset.sure) { btn.dataset.sure = '1'; btn.textContent = 'Tap again to delete'; return; }
      return removeMovie(id);
    }
    if (a === 'watch') return watch(id);
    review(id, a, a === 'rejected' ? find('ask', id).querySelector('input').value.trim() : '', btn);
  }

  /* ask the server first; if it fails, the admin account saves the decision straight to the database */
  function review(id, status, reason, btn) {
    var doc = window.fbDb.collection('premier_movies').doc(id), change = { status: status, note: reason };
    var done = status === 'approved' ? 'Approved. The movie is published.' : 'Rejected. Viewers cannot see it.';
    btn.disabled = true; note(id, 'Saving…');
    window.__premierReview(user(), id, change)
      .then(function () {
        movies.forEach(function (m) { if (String(m.id) === String(id)) { m.status = status; m.note = reason; } });
        notes[id] = done; say(done); render();
        doc.update({ reviewedAt: Date.now(), reviewedBy: user().email || user().uid }).catch(function (e) { console.warn('[premier admin] log details not saved', e); });
      })
      .catch(function (e) { btn.disabled = false; note(id, 'Not saved: ' + (e.name === 'AbortError' ? 'the server did not answer. Try again.' : e.message)); });
  }

  /* where the video is: server link first, then the stored file itself */
  function videoLink(id) {
    var u = user(), token;
    return u.getIdToken().then(function (t) {
      token = t;
      return window.__premierCall(u, '/api/premier/video/' + id).then(function (j) { return j.url; });
    }).catch(function (serverError) {
      return window.fbDb.collection('premier_videos').doc(id).get().then(function (d) {
        if (!d.exists) throw new Error('No video file is recorded for this movie.');
        var v = d.data();
        if (v.bucket !== 'cloudinary') return window.fbStorage.ref(v.path).getDownloadURL();
        return fetch('/api/premier/upload-sign', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: JSON.stringify({ id: Number(id) }) })
          .then(function (r) { return r.json(); }).then(function (sign) {
            var cloud = /v1_1\/([^\/]+)\//.exec(sign.url || '');
            if (!cloud || (sign.fields && sign.fields.type === 'authenticated')) throw serverError;
            return 'https://res.cloudinary.com/' + cloud[1] + '/video/' + ((sign.fields && sign.fields.type) || 'upload') + '/' + v.path + '.' + (v.format || 'mp4');
          });
      });
    });
  }
  function watch(id) {
    note(id, 'Opening video…');
    videoLink(id).then(function (url) {
      var x = document.createElement('video'); x.src = url; x.controls = true; x.playsInline = true; x.preload = 'metadata';
      x.style.cssText = 'width:100%;margin-top:8px;border-radius:10px;background:#000';
      x.onerror = function () { note(id, 'The video file could not be played. The server needs fixing to open it.'); };
      x.onplaying = function () { (window.__premierSeen = window.__premierSeen || {})[id] = true; note(id, 'Video played. You can approve it now.'); };
      players = {}; players[id] = x;
      note(id, ''); render();
    }).catch(function (e) { note(id, 'Cannot open the video: ' + (e.code || e.message)); });
  }

  function removeMovie(id) {
    var db = window.fbDb, video = db.collection('premier_videos').doc(id);
    video.get().then(function (d) {
      var cloud = d.exists && d.data().bucket === 'cloudinary', path = d.exists && !cloud && d.data().path, batch = db.batch();
      batch.delete(db.collection('premier_movies').doc(id)); batch.delete(video);
      return batch.commit().then(function () {
        say(cloud ? 'Movie deleted. Also remove its video in your Cloudinary dashboard.' : 'Movie deleted.');
        if (path) return window.fbStorage.ref(path).delete().catch(function (e) { console.warn('[premier admin] video file kept', e); say('Movie removed. Its video file is still in Storage.'); });
      });
    }).catch(failed);
  }

  window.addEventListener('click', function (e) {
    if (!e.target.closest) return;
    var f = e.target.closest('#pm-filter button[data-v]');
    if (f) { view = f.dataset.v; return render(); }
    if (e.target.closest('#pm-list button[data-a]')) act(e);
    if (e.target.closest('.admin-nav-tab[data-tab="admin-movies-tab"]')) { view = 'pending'; render(); }
  }, true);

  /* any admin tab tap starts the listener, so the pending count shows without opening Movies */
  document.addEventListener('click', function (e) {
    if (e.target.closest && e.target.closest('.admin-nav-tab') && isAdmin()) load();
  });
})();
/* Premier movie files: Cloudinary while the server has its keys, otherwise Firebase Storage */
window.__premierUpload = function (user, id, ref, file, meta, onPct) {
  return user.getIdToken().then(function (t) {
    return fetch('/api/premier/upload-sign', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + t }, body: JSON.stringify({ id: id }) });
  }).then(function (r) { return r.json().then(function (j) { if (!r.ok) throw new Error(j.error || r.status); return j; }); })
    .then(function (sign) {
      return new Promise(function (resolve, reject) {
        if (sign.off) { /* Firebase Storage */
          var task = ref.put(file, meta), timer, stalled = false;
          var watch = function () { clearTimeout(timer); timer = setTimeout(function () { stalled = true; task.cancel(); }, 120000); };
          watch();
          return task.on('state_changed', function (s) { watch(); onPct(Math.min(99, Math.floor(s.bytesTransferred / s.totalBytes * 100))); },
            function (err) { clearTimeout(timer); reject(stalled ? new Error('The upload stopped moving. Check your connection and try again.') : err); },
            function () { clearTimeout(timer); resolve({ path: ref.fullPath, bucket: ref.bucket }); });
        }
        if (file.size > 100 * 1000 * 1000) return reject(new Error('Test uploads are limited to 100 MB. Choose a shorter video.'));
        /* Cloudinary, in 6 MB parts: each part is confirmed and retried on its own */
        var PART = 6 * 1024 * 1024, key = 'premier-' + id + '-' + Date.now();
        (function send(start, tries) {
          var end = Math.min(start + PART, file.size), body = new FormData(), xhr = new XMLHttpRequest();
          Object.keys(sign.fields).forEach(function (k) { body.append(k, sign.fields[k]); });
          body.append('file', file.slice(start, end), file.name || 'movie.mp4');
          function again(message) {
            if (tries < 3) return setTimeout(function () { send(start, tries + 1); }, 3000 * (tries + 1));
            reject(new Error(message));
          }
          xhr.open('POST', sign.url);
          xhr.setRequestHeader('X-Unique-Upload-Id', key);
          xhr.setRequestHeader('Content-Range', 'bytes ' + start + '-' + (end - 1) + '/' + file.size);
          xhr.timeout = 600000;
          xhr.upload.onprogress = function (e) { if (e.lengthComputable) onPct(Math.min(99, Math.floor((start + (end - start) * e.loaded / e.total) / file.size * 100))); };
          xhr.onload = function () {
            var j = {}; try { j = JSON.parse(xhr.responseText); } catch (e) {}
            if (xhr.status !== 200) {
              var message = (j.error && j.error.message) || 'Upload failed (' + xhr.status + ')';
              return xhr.status >= 500 ? again(message) : reject(new Error(message));
            }
            if (end < file.size) return send(end, 0);
            onPct(100); resolve({ path: j.public_id, bucket: 'cloudinary', format: j.format || 'mp4' });
          };
          xhr.onerror = xhr.ontimeout = function () { again('Upload failed. Check your connection.'); };
          xhr.send(body);
        })(0, 0);
      });
    });
};

/* saves the movie through the server, retrying so a finished upload is not lost */
window.__premierSave = function (user, data, tries) {
  return window.__premierCall(user, '/api/premier/movies', data).catch(function (e) {
    if ((tries || 0) >= 2) throw e;
    return new Promise(function (r) { setTimeout(r, 3000); }).then(function () { return window.__premierSave(user, data, (tries || 0) + 1); });
  });
};

window.__premierCall = function (user, path, body) {
  return user.getIdToken().then(function (t) {
    var stop = new AbortController(); setTimeout(function () { stop.abort(); }, 45000);
    return fetch(path, { signal: stop.signal, method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + t }, body: body ? JSON.stringify(body) : undefined });
  }).then(function (r) {
    return r.json().catch(function () { throw new Error('Premier server not reachable (' + r.status + '). Open the live website.'); })
      .then(function (j) { if (!r.ok) throw new Error(j.error || r.status); return j; });
  });
};
/* producer applications waiting for an admin (Premier Admin view and Control Panel) */
/* approve or reject. A movie stuck only on this device (an old save that never finished) is sent to the server first */
window.__premierReview = function (user, id, change) {
  if (change.status === 'approved' && !(window.__premierSeen || {})[id]) return Promise.reject(new Error('Play the video first, then tap Approve.'));
  function send() { return window.__premierCall(user, '/api/premier/review/' + id, change); }
  return send().catch(function (e) {
    if (!/MOVIE_NOT_SAVED|NOT_FOUND/.test(e.message)) throw e;
    var db = window.fbDb, local = { source: 'cache' };
    var lost = function () { throw new Error('This movie never reached the server. Please upload it again.'); };
    return Promise.all([db.collection('premier_movies').doc(String(id)).get(local), db.collection('premier_videos').doc(String(id)).get(local)])
      .then(function (d) {
        if (!d[0].exists || !d[1].exists) lost();
        return window.__premierSave(user, { movie: d[0].data(), file: d[1].data() });
      }, lost).then(send);
  });
};

window.__premierApplications = function (box, user) {
  var d = box.ownerDocument;
  function el(tag, text, css, to) { var n = d.createElement(tag); n.textContent = text || ''; n.style.cssText = css || ''; to.appendChild(n); return n; }
  var B = 'min-height:44px;padding:0 18px;margin:8px 8px 0 0;border:0;border-radius:10px;color:#fff;font-weight:700;background:';
  function reload() { window.__premierApplications(box, user); if (box.ownerDocument.defaultView.__premierRefresh) box.ownerDocument.defaultView.__premierRefresh(); }

  /* full screen preview: the decision buttons exist only here */
  function preview(item, movie) {
    var back = el('div', '', 'position:fixed;inset:0;z-index:2147483647;overflow:auto;background:#eef0f8;color:#101736;padding:20px', d.body);
    el('button', 'Close preview', B + '#4a5270', back).onclick = function () { back.remove(); };
    el('h2', movie ? item.title : item.studio, 'font-weight:800;font-size:22px;margin:16px 0 8px', back);
    var rows = movie ? [['Producer', item.producer], ['Genre', item.genre], ['Year', item.year], ['Access', item.tier + (item.price ? ', ₦' + item.price : '')], ['Description', item.desc]]
      : [['Applicant', item.name], ['Email', String(item.email || '').replace(/[+.]premier@/, '@')], ['Phone', item.phone], ['About their films', item.about], ['Applied', item.at ? new Date(item.at).toLocaleString() : ''], ['Film rights', 'Confirmed by applicant']];
    if (movie && item.poster) el('img', '', 'max-width:100%;max-height:220px;border-radius:10px', back).src = item.poster;
    rows.forEach(function (r) { el('p', r[0] + ': ' + (r[1] || 'Not given'), 'margin:6px 0;word-break:break-word;white-space:pre-wrap', back); });
    var reason, ok, msg, video;
    if (movie) {
      video = el('video', '', 'display:block;width:100%;margin-top:10px;background:#000;border-radius:10px', back);
      video.controls = true; video.setAttribute('playsinline', '');
      reason = el('input', '', 'display:block;width:100%;box-sizing:border-box;min-height:44px;margin-top:12px;padding:0 10px;border:1px solid #aab;border-radius:10px', back);
      reason.placeholder = 'Reason (needed to reject)';
    }
    function decide(status) {
      if (movie && status === 'rejected' && !reason.value.trim()) { msg.textContent = 'Type a reason first.'; return; }
      msg.textContent = 'Saving…'; ok.disabled = no.disabled = true;
      var job = movie ? window.__premierReview(user, item.id, { status: status, note: reason.value.trim() })
        : window.__premierCall(user, '/api/premier/producers/' + encodeURIComponent(item.uid), { status: status });
      job.then(function () { back.remove(); reload(); }, function (e) { ok.disabled = no.disabled = false; msg.textContent = 'Not saved: ' + e.message; });
    }
    ok = el('button', movie ? 'Approve and publish' : 'Approve producer', B + '#0f6b35', back);
    var no = el('button', 'Reject', B + '#a51d1d', back);
    msg = el('p', '', 'font-weight:700', back);
    ok.onclick = function () { decide('approved'); }; no.onclick = function () { decide('rejected'); };
    if (movie) {
      ok.disabled = true; ok.style.opacity = '.5'; msg.textContent = 'Play the video to unlock approval.';
      video.onplaying = function () { (window.__premierSeen = window.__premierSeen || {})[item.id] = true; ok.disabled = false; ok.style.opacity = '1'; msg.textContent = ''; };
      video.onerror = function () { msg.textContent = 'This video could not be played.'; };
      window.__premierCall(user, '/api/premier/video/' + item.id).then(function (j) { video.src = j.url; }, function (e) { msg.textContent = e.message; });
    }
  }

  box.style.cssText = 'margin:12px;padding:14px;border-radius:14px;background:#1b1b22;color:#fff';
  box.textContent = 'Loading approvals…';
  window.__premierCall(user, '/api/premier/producers').then(function (j) {
    box.textContent = '';
    [['Sign-up applications', j.list, false], ['Movies waiting', j.movies || [], true]].forEach(function (g) {
      el('h3', g[0] + ' (' + g[1].length + ')', 'font-weight:800;margin-top:10px', box);
      g[1].forEach(function (item) {
        var card = el('div', '', 'margin-top:10px', box);
        el('strong', g[2] ? item.title + ' (' + item.producer + ')' : item.studio + ' (' + item.name + ')', 'display:block', card);
        el('button', 'Preview', B + '#1B2B8B', card).onclick = function () { preview(item, g[2]); };
      });
    });
    el('button', 'Refresh', B + '#4a5270', box).onclick = reload;
  }).catch(function (e) {
    var why = e.message;
    if (/Admin accounts only/.test(why)) why = /[+.]premier@/.test(user.email || '') ? 'This phone is signed in to a producer account. Log out, then sign in with your admin account.'
      : !user.emailVerified ? 'Verify your admin email, then log out and sign in again.' : why;
    box.textContent = 'Approvals: ' + why;
  });
};

/* Admin Control Panel: Approvals tab */
document.addEventListener('click', function (e) {
  if (!e.target.closest || !e.target.closest('.admin-nav-tab[data-tab="admin-approvals-tab"]')) return;
  var tab = document.getElementById('admin-approvals-tab'), user = window.fbAuth && window.fbAuth.currentUser;
  if (!tab) return;
  if (!user) { tab.textContent = 'Sign in with your admin account.'; return; }
  if (!tab.firstElementChild) { tab.textContent = ''; tab.appendChild(document.createElement('div')); }
  window.__premierApplications(tab.firstElementChild, user);
});

/* Admin Control Panel, Overview tab: the biggest balances, to check before withdrawals */
document.addEventListener('click', function (e) {
  var tab = e.target.closest && e.target.closest('.admin-nav-tab[data-tab="admin-overview-tab"]');
  var box = document.getElementById('admin-overview-tab'), user = window.fbAuth && window.fbAuth.currentUser;
  if (!tab || !box || !user || document.getElementById('bal-audit')) return;
  var wrap = document.createElement('div'); wrap.id = 'bal-audit'; wrap.style.cssText = 'margin:12px 0;padding:14px;border-radius:14px;background:#fff;color:#1a2340';
  var button = document.createElement('button'); button.type = 'button'; button.textContent = 'Check largest balances';
  button.style.cssText = 'min-height:44px;padding:0 18px;border:0;border-radius:10px;background:#1B2B8B;color:#fff;font-weight:700';
  var out = document.createElement('div'); wrap.appendChild(button); wrap.appendChild(out); box.insertBefore(wrap, box.firstChild);
  button.onclick = function () {
    out.textContent = 'Loading…';
    window.__premierCall(user, '/api/admin/balance-audit').then(function (j) {
      out.textContent = '';
      Object.keys(j.lists).forEach(function (field) {
        var h = document.createElement('h4'); h.textContent = field; h.style.cssText = 'margin:14px 0 6px;font-weight:800'; out.appendChild(h);
        j.lists[field].forEach(function (u) { var p = document.createElement('p'); p.textContent = u.name + ': ' + u.value; p.style.cssText = 'font-size:13px;word-break:break-word'; p.title = u.id; out.appendChild(p); });
      });
    }).catch(function (err) { out.textContent = 'Could not load: ' + err.message; });
  };
});
/* Home dashboard: newest approved Premier movies. No sign-in token is sent, so only published films come back. */
(function () {
  function el(tag, css, to, text) { var n = document.createElement(tag); n.style.cssText = css; if (text) n.textContent = text; to.appendChild(n); return n; }
  function load() {
    var card = document.getElementById('dashboard-premier-card'), rail = document.getElementById('dashboard-premier-rail');
    if (!card || !rail) return;
    fetch('/api/premier/list').then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); }).then(function (j) {
      var list = j.movies.filter(function (m) { return m.status === 'approved'; }).sort(function (a, b) { return b.id - a.id; }).slice(0, 10);
      rail.textContent = '';
      card.style.display = list.length ? '' : 'none';
      list.forEach(function (m) {
        var b = el('button', 'flex:0 0 220px;scroll-snap-align:start;border:0;padding:0;background:none;color:inherit;text-align:left;cursor:pointer', rail);
        b.type = 'button'; b.setAttribute('aria-label', 'Watch ' + m.title);
        var box = el('span', 'display:block;position:relative;height:140px;border-radius:12px;overflow:hidden;background:#101736', b);
        if (/^(data:image\/jpeg;base64,|https:\/\/)/.test(m.poster || '')) el('img', 'width:100%;height:100%;object-fit:cover', box).src = m.poster;
        el('span', 'position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);width:42px;height:42px;line-height:42px;text-align:center;border-radius:50%;background:rgba(229,9,20,.92);color:#fff;font-size:16px', box, '\u25B6');
        el('span', 'display:block;margin-top:6px;font-weight:700;font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis', b, m.title);
        el('span', 'display:block;font-size:12px;color:var(--text-muted)', b, m.tier === 'free' ? 'Free. Watch now' : m.tier === 'subscription' ? 'Premier Pass' : 'Rent \u20A6' + m.price);
        b.onclick = function () { window.__premierWant = Number(m.id); if (window.__premierOpen) window.__premierOpen(); };
      });
    }).catch(function (e) { console.warn('[premier home]', e.message); });
  }
  load();
  setInterval(function () { if (!document.hidden) load(); }, 300000);
  document.addEventListener('empyrean-section-change', load);
})();