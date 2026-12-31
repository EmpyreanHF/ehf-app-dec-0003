'use strict';
// Empyrean Premier: all Premier server routes. Loaded by server.js.
const crypto = require('crypto');

module.exports = function (app, _getAdmin, _verifyFlwTxRef) {
// ── Film term (2026-12-30): the producer picks how long a film shows. The clock starts at approval; when it
// runs out the film is 'ended' (hidden, no new rentals) and its contract is over. Payout is due 48h later.
const TERMS = [30, 90, 180, 365];
let _swept = 0;
async function _endExpired() {
    const admin = _getAdmin();
    if (!admin || Date.now() - _swept < 60000) return;
    _swept = Date.now();
    const s = await admin.firestore().collection('premier_movies').where('status', '==', 'approved').get();
    await Promise.all(s.docs.map(d => {
        const m = d.data();
        if (!TERMS.includes(m.termDays)) return null; // films from before terms existed
        if (!m.endsAt) return d.ref.update({ startsAt: Date.now(), endsAt: Date.now() + m.termDays * 86400000 });
        return m.endsAt <= Date.now() ? d.ref.update({ status: 'ended' }) : null;
    }));
}
app.use(['/api/premier', '/api/admin/premier-payouts'], async (req, res, next) => {
    try { await _endExpired(); } catch (e) { console.warn('[Premier term]', e.message); }
    next();
});

// ── Empyrean Premier ── verified purchases and gated video links ──
async function _premierUser(admin, req) {
    const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
    if (!m) return null;
    try { return await admin.auth().verifyIdToken(m[1]); } catch (e) { return null; }
}

// Empyrean Premier: views, streaming now, likes, shares, producer analytics, media links.
// Counters live in collections that only this server writes.
(function (getAdmin, getUser) {
    const live = new Map(); // movie|viewer -> { last, secs, day }  (in memory: assumes one server instance)
    const hash = s => crypto.createHash('sha256').update(s).digest('hex').slice(0, 32);
    const dayOf = t => new Date(t + 3600000).toISOString().slice(0, 10); // Lagos day
    const who = (user, req) => user ? user.uid : 'g' + hash(String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',').pop().trim() + req.headers['user-agent']);
    const watching = id => [...live].filter(([k, v]) => k.startsWith(id + '|') && Date.now() - v.last < 40000).length;
    setInterval(() => { for (const [k, v] of live) if (Date.now() - v.last > 120000) live.delete(k); }, 60000).unref();

    function route(method, path, fn) {
        app[method](path, async (req, res) => {
            const admin = getAdmin();
            if (!admin) return res.status(503).json({ error: 'Server not configured' });
            try {
                await fn(req, res, admin.firestore(), await getUser(admin, req));
            } catch (e) {
                console.error('[Premier stats]', e.message);
                res.status(500).json({ error: 'Something went wrong' });
            }
        });
    }
    async function movieOf(db, req) {
        const id = String(Number(req.params.id));
        const m = (await db.collection('premier_movies').doc(id).get()).data();
        return m && m.status === 'approved' ? { id, m, ref: db.collection('premier_stats').doc(id) } : null;
    }
    // add n to a total and to today's figure, only if `marker` changes (stops double counting)
    function count(db, ref, marker, field, n) {
        return db.runTransaction(async tx => {
            const had = (await tx.get(marker)).exists;
            if (n > 0 ? had : !had) return;
            const s = (await tx.get(ref)).data() || {};
            const days = s.days || {}, d = dayOf(Date.now());
            days[d] = days[d] || {};
            days[d][field] = (days[d][field] || 0) + n;
            if (n > 0) tx.set(marker, { at: Date.now() }); else tx.delete(marker);
            tx.set(ref, Object.assign(s, { [field]: Math.max(0, (s[field] || 0) + n), days }));
        });
    }
    async function summary(ref, id, user) {
        const s = (await ref.get()).data() || {};
        const liked = !!user && (await ref.collection('likes').doc(user.uid).get()).exists;
        return { views: s.views || 0, likes: s.likes || 0, shares: s.shares || 0, watching: watching(id), liked };
    }

    route('get', '/api/premier/stats/:id', async (req, res, db, user) => {
        const x = await movieOf(db, req);
        if (!x) return res.status(404).json({ error: 'Movie not found' });
        res.json(await summary(x.ref, x.id, user));
    });

    // the player calls this every 15s while the video is actually playing
    route('post', '/api/premier/stats/:id/ping', async (req, res, db, user) => {
        const x = await movieOf(db, req);
        if (!x || (x.m.tier !== 'free' && !user)) return res.status(404).json({ error: 'Movie not found' });
        if (x.m.tier === 'subscription') { // Pass money follows these views, so only active members count
            const subs = await db.collection('premier_purchases').where('uid', '==', user.uid).get();
            if (!subs.docs.some(d => d.data().type === 'sub' && d.data().expiresAt > Date.now())) return res.json(await summary(x.ref, x.id, user));
        }
        const viewer = who(user, req), key = x.id + '|' + viewer, now = Date.now();
        const v = live.get(key) || { last: now, secs: 0 };
        v.secs += Math.min((now - v.last) / 1000, 20);
        v.last = now;
        live.set(key, v);
        const day = dayOf(now);
        if (v.secs >= 30 && v.day !== day && viewer !== x.m.uid) { // one view per person per day
            await count(db, x.ref, x.ref.collection('seen').doc(day + '_' + viewer), 'views', 1);
            v.day = day;
        }
        res.json(await summary(x.ref, x.id, user));
    });

    route('post', '/api/premier/stats/:id/like', async (req, res, db, user) => {
        if (!user) return res.status(401).json({ error: 'Please sign in to like.' });
        const x = await movieOf(db, req);
        if (!x) return res.status(404).json({ error: 'Movie not found' });
        await count(db, x.ref, x.ref.collection('likes').doc(user.uid), 'likes', req.body && req.body.on ? 1 : -1);
        res.json(await summary(x.ref, x.id, user));
    });

    route('post', '/api/premier/stats/:id/share', async (req, res, db, user) => {
        const x = await movieOf(db, req);
        if (!x) return res.status(404).json({ error: 'Movie not found' });
        await count(db, x.ref, x.ref.collection('shared').doc(dayOf(Date.now()) + '_' + who(user, req)), 'shares', 1);
        res.json(await summary(x.ref, x.id, user));
    });

    async function report(db, uid, money) {
        const snap = await db.collection('premier_movies').where('uid', '==', uid).get();
        const now = Date.now(), since = n => dayOf(now - (n - 1) * 86400000);
        const add = (days, from, f) => Object.keys(days).filter(d => d >= from).reduce((t, d) => t + (days[d][f] || 0), 0);
        return Promise.all(snap.docs.map(async doc => {
            const s = (await db.collection('premier_stats').doc(doc.id).get()).data() || {};
            const days = s.days || {}, first = Object.keys(days).sort()[0];
            const buys = money ? (await db.collection('premier_purchases').where('movieId', '==', Number(doc.id)).get()).docs.map(b => b.data()) : [];
            const out = { title: doc.data().title, watching: watching(doc.id), ranges: {}, projection: null };
            for (const [name, n] of [['7 days', 7], ['30 days', 30], ['All time', 0]]) {
                const r = {};
                for (const f of ['views', 'likes', 'shares']) r[f] = n ? add(days, since(n), f) : s[f] || 0;
                if (money) r.earnings = Math.round(buys.filter(b => !n || dayOf(b.expiresAt - 48 * 3600000) >= since(n)).reduce((t, b) => t + b.amount, 0) * 0.7);
                out.ranges[name] = r;
            }
            // estimate: the average day of the last 14, carried forward 28 days; needs a week of history
            if (first && first <= since(8)) {
                const span = first <= since(14) ? 14 : Math.round((now - Date.parse(first)) / 86400000);
                out.projection = {};
                for (const f of ['views', 'likes', 'shares']) out.projection[f] = Math.round((s[f] || 0) + add(days, since(span), f) / span * 28);
            }
            return out;
        }));
    }

    route('get', '/api/premier/analytics', async (req, res, db, user) => {
        if (!user) return res.status(401).json({ error: 'Please sign in.' });
        res.set('Cache-Control', 'no-store').json({ films: await report(db, user.uid, true) });
    });

    route('post', '/api/premier/media-link', async (req, res, db, user) => {
        if (!user) return res.status(401).json({ error: 'Please sign in.' });
        const links = db.collection('premier_media');
        const old = await links.where('uid', '==', user.uid).get();
        await Promise.all(old.docs.map(d => d.ref.delete()));
        if (req.body && req.body.off) return res.json({ off: true });
        const token = crypto.randomBytes(24).toString('hex');
        await links.doc(hash(token)).set({ uid: user.uid, expiresAt: Date.now() + 7 * 86400000 });
        res.json({ path: '/premier-media/' + token });
    });

    // read-only page for press and sponsors: no earnings, no viewer names
    route('get', '/premier-media/:token', async (req, res, db) => {
        const link = (await db.collection('premier_media').doc(hash(req.params.token)).get()).data();
        res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', 'Referrer-Policy': 'no-referrer' });
        if (!link || link.expiresAt < Date.now()) return res.status(404).send('This media link has expired or was turned off.');
        const esc = t => String(t).replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
        const films = await report(db, link.uid, false);
        res.send('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Empyrean Premier media report</title>' +
            '<body style="font-family:sans-serif;background:#0b0b0f;color:#fff;padding:16px"><h1>Empyrean Premier media report</h1>' +
            films.map(f => { const r = f.ranges['All time']; return '<h2>' + esc(f.title) + '</h2><p>' + r.views + ' views, ' + r.likes + ' likes, ' + r.shares + ' shares, ' + f.watching + ' streaming now</p>'; }).join(''));
    });
})(_getAdmin, _premierUser);

app.post('/api/premier/confirm', async (req, res) => {
    const admin = _getAdmin();
    if (!admin) return res.status(503).json({ error: 'Server not configured' });
    try {
        const uid = (await _premierUser(admin, req) || {}).uid;
        if (!uid) return res.status(401).json({ error: 'Please sign in.' });
        const { txRef, type, movieId } = req.body || {};
        if (!/^[\w-]{6,80}$/.test(String(txRef)) || !['rent', 'sub'].includes(type)) return res.status(400).json({ error: 'Bad request' });
        const flw = await _verifyFlwTxRef(txRef);
        const d = (flw && flw.data) || {};
        if (flw.status !== 'success' || d.status !== 'successful' || d.currency !== 'NGN' || d.tx_ref !== txRef ||
            (d.meta || {}).purpose !== 'premier_' + type) return res.status(402).json({ error: 'Payment not confirmed' });

        const db = admin.firestore();
        const buyRef = db.collection('premier_purchases').doc(txRef); // one use per payment
        const movieRef = type === 'rent' ? db.collection('premier_movies').doc(String(Number(movieId))) : null;
        await db.runTransaction(async (tx) => {
            const old = await tx.get(buyRef);
            if (old.exists) {
                if (old.data().uid !== uid) throw new Error('Payment already used');
                return;
            }
            let price = 3000, movie = null;
            if (movieRef) {
                movie = (await tx.get(movieRef)).data();
                if (!movie || movie.status !== 'approved' || movie.tier !== 'tvod' || !(movie.price > 0)) throw new Error('Movie not available');
                price = movie.price;
            }
            if (!(d.amount >= price)) throw new Error('Amount too low');
            tx.create(buyRef, Object.assign({ uid, type, txRef, amount: d.amount, transactionId: d.id,
                expiresAt: Date.now() + (type === 'sub' ? 30 * 24 : 48) * 3600000 },
                movieRef ? { movieId: Number(movieId) } : {}));
            if (movieRef) tx.update(movieRef, { rentals: admin.firestore.FieldValue.increment(1) });
        });
        res.json({ ok: true });
    } catch (err) {
        console.warn('[Premier confirm]', err.message);
        res.status(400).json({ error: err.message });
    }
});

// Premier test storage: Cloudinary is used only while all three keys are set. Remove them to go back to Firebase.
const _cldSha1 = (s, enc) => require('crypto').createHash('sha1').update(s + process.env.CLOUDINARY_API_SECRET).digest(enc);
const _cldName = () => process.env.CLOUDINARY_CLOUD_NAME; // Premier movie account only, never CLOUDINARY_CLOUD
const _cldOn = () => !!(_cldName() && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET);
// ── Premier producers and admin review. premier_producers is written only here. ──
function _premierRoute(method, path, adminOnly, fn) {
    app[method](path, async (req, res) => {
        const admin = _getAdmin();
        if (!admin) return res.status(503).json({ error: 'Server not configured' });
        let isBoss = false;
        try {
            const user = await _premierUser(admin, req);
            if (!user) return res.status(401).json({ error: 'Please sign in.' });
            isBoss = user.admin === true || ['chiefadmin@empyreanhumanitarianfoundation.com', 'admin@empyrean.com'].includes(user.email);
            const db = admin.firestore();
            const me = (await db.collection('users').doc(user.uid).get()).data() || {};
            const boss = me.isAdmin === true || user.admin === true ||
                ['chiefadmin@empyreanhumanitarianfoundation.com', 'admin@empyrean.com'].includes(user.email);
            // enrolled admins may review Premier, but not open money reports
            const reviewer = boss || (path.startsWith('/api/premier/') && await _enrolledAdmin(db, user));
            isBoss = reviewer;
            if (adminOnly && !reviewer) return res.status(403).json({ error: 'Admin accounts only.' });
            res.set('Cache-Control', 'no-store');
            await fn(req, res, db, user, reviewer);
        } catch (err) {
            console.error('[Premier]', method, path, err.code || '', err.message);
            res.status(500).json({ error: isBoss ? 'Server error: ' + String(err.message).slice(0, 200) : 'Something went wrong. Please try again.' });
        }
    });
}
// Admins added under "Enroll Admin Users". Verified email only, so nobody can claim an enrolled address.
async function _enrolledAdmin(db, user) {
    if (!user || !user.email || user.email_verified !== true) return false;
    return !(await db.collection('admin_users').where('email', '==', user.email.toLowerCase()).limit(1).get()).empty;
}
// The movie list, read by the server so browser rules or a stalled database connection cannot empty the screen.
app.get('/api/premier/list', async (req, res) => {
    const admin = _getAdmin();
    if (!admin) return res.status(503).json({ error: 'Server not configured' });
    try {
        const db = admin.firestore(), col = db.collection('premier_movies');
        const user = await _premierUser(admin, req);
        let reviewer = false;
        if (user) {
            const me = (await db.collection('users').doc(user.uid).get()).data() || {};
            reviewer = me.isAdmin === true || user.admin === true ||
                ['chiefadmin@empyreanhumanitarianfoundation.com', 'admin@empyrean.com'].includes(user.email) || await _enrolledAdmin(db, user);
        }
        const snaps = reviewer ? [await col.get()] : [await col.where('status', '==', 'approved').get()];
        if (user && !reviewer) snaps.push(await col.where('uid', '==', user.uid).get());
        const all = {};
        snaps.forEach(s => s.docs.forEach(d => {
            const m = Object.assign({}, d.data());
            if (!reviewer && (!user || m.uid !== user.uid)) delete m.note;
            all[d.id] = m;
        }));
        res.set('Cache-Control', 'no-store').json({ movies: Object.values(all), reviewer });
    } catch (err) {
        console.error('[Premier list]', err.code || '', err.message);
        res.status(500).json({ error: 'Could not load movies' });
    }
});
async function _producerStatus(db, uid, boss) {
    if (boss) return 'approved';
    const p = (await db.collection('premier_producers').doc(uid).get()).data();
    if (p) return p.status;
    // producers whose films were approved before sign-up existed stay approved
    const films = await db.collection('premier_movies').where('uid', '==', uid).get();
    if (!films.docs.some(d => d.data().status === 'approved')) return 'none';
    await db.collection('premier_producers').doc(uid).set({ status: 'approved', at: Date.now() });
    return 'approved';
}
_premierRoute('get', '/api/premier/producer', false, async (req, res, db, user, boss) => {
    res.json({ status: await _producerStatus(db, user.uid, boss) });
});
_premierRoute('post', '/api/premier/producer', false, async (req, res, db, user, boss) => {
    const b = req.body || {}, t = k => String(b[k] || '').trim().slice(0, 500);
    if (!t('name') || !t('studio') || !t('phone') || b.rights !== true) return res.status(400).json({ error: 'Fill in your name, studio and phone, and confirm your rights.' });
    if (await _producerStatus(db, user.uid, boss) === 'approved') return res.json({ status: 'approved' });
    await db.collection('premier_producers').doc(user.uid).set({ name: t('name'), studio: t('studio'), phone: t('phone'), about: t('about'), email: user.email || '', status: 'pending', at: Date.now(),
        rightsConfirmed: true, termsVersion: '2026-12-30-monthly', termsAcceptedAt: Date.now() }); // proof the producer accepted /producer-terms
    res.json({ status: 'pending' });
});
// admins: the largest balances, for checking by hand before any withdrawal
_premierRoute('get', '/api/admin/balance-audit', true, async (req, res, db) => {
    const lists = {};
    for (const field of ['empyBalance', 'giftTokenBalance', 'liveStreamIncome', 'fiatBalance.NGN']) {
        const s = await db.collection('users').orderBy(field, 'desc').limit(20).get();
        lists[field] = s.docs.map(d => ({ id: d.id, name: d.data().fullName || d.data().email || d.id, value: field.split('.').reduce((o, k) => (o || {})[k], d.data()) }));
    }
    res.json({ lists });
});
_premierRoute('get', '/api/premier/producers', true, async (req, res, db) => {
    const s = await db.collection('premier_producers').where('status', '==', 'pending').get();
    const m = await db.collection('premier_movies').where('status', '==', 'pending').get();
    res.json({ list: s.docs.map(d => Object.assign({ uid: d.id }, d.data())), movies: m.docs.map(d => d.data()) });
});
_premierRoute('post', '/api/premier/producers/:uid', true, async (req, res, db) => {
    const status = req.body && req.body.status;
    if (!['approved', 'rejected'].includes(status)) return res.status(400).json({ error: 'Invalid status' });
    await db.collection('premier_producers').doc(req.params.uid).update({ status });
    res.json({ status });
});
_premierRoute('post', '/api/premier/review/:id', true, async (req, res, db) => {
    const status = req.body && req.body.status;
    if (!['approved', 'rejected'].includes(status)) return res.status(400).json({ error: 'Invalid status' });
    const ref = db.collection('premier_movies').doc(String(Number(req.params.id)));
    const cur = (await ref.get()).data();
    if (!cur) return res.status(404).json({ error: 'MOVIE_NOT_SAVED' });
    if (cur.status === 'ended') return res.status(409).json({ error: 'This film\u2019s term has ended. The producer must submit it again.' });
    await ref.update({ status, note: String(req.body.note || '').slice(0, 300) });
    res.json({ status });
});

// Saves an uploaded movie. Done here so a stalled browser database connection or stale rules cannot block it.
_premierRoute('post', '/api/premier/movies', false, async (req, res, db, user, boss) => {
    if (await _producerStatus(db, user.uid, boss) !== 'approved') return res.status(403).json({ error: 'Your producer account is not approved yet.' });
    const b = req.body || {}, m = b.movie || {}, f = b.file || {};
    const t = (v, n) => String(v || '').trim().slice(0, n);
    const id = Number(m.id), path = String(f.path || '');
    if (!id || !t(m.title, 200) || !['free', 'subscription', 'tvod'].includes(m.tier)) return res.status(400).json({ error: 'Movie title or tier is missing.' });
    if (!path.startsWith('premier/' + user.uid + '/' + id)) return res.status(400).json({ error: 'Invalid video record' });
    const ref = db.collection('premier_movies').doc(String(id));
    const old = (await ref.get()).data();
    if (old) return old.uid === user.uid ? res.json({ status: old.status }) : res.status(409).json({ error: 'Please upload again.' });
    const termDays = Number(m.termDays) || 0;
    if (!boss && !TERMS.includes(termDays)) return res.status(400).json({ error: 'Choose how long the film should be shown.' });
    const poster = String(m.poster || '');
    const status = boss && b.publish === true ? 'approved' : 'pending';
    const batch = db.batch();
    batch.set(ref, { id, uid: user.uid, title: t(m.title, 200), producer: t(m.producer, 200), genre: t(m.genre, 60),
        year: Number(m.year) || new Date().getFullYear(), tier: m.tier, price: m.tier === 'tvod' ? Number(m.price) || 1500 : 0,
        desc: t(m.desc, 3000), status, rentals: 0, views: 0, poster: poster.length < 200000 ? poster : '', termDays: TERMS.includes(termDays) ? termDays : 0 });
    batch.set(db.collection('premier_videos').doc(String(id)), { uid: user.uid, path, bucket: t(f.bucket, 200), format: t(f.format, 8).replace(/\W/g, '') });
    await batch.commit();
    res.json({ status });
});

// ── Producer bank details and payouts. Stored on premier_producers / premier_payouts, which browsers cannot read. ──
async function _flw(path, body) {
    const r = await fetch('https://api.flutterwave.com/v3/' + path, { method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(30000),
        headers: { Authorization: 'Bearer ' + process.env.FLW_SECRET_KEY, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    if (r.status >= 500) throw new Error('Flutterwave is not responding');
    return r.json();
}
_premierRoute('get', '/api/premier/banks', false, async (req, res, db, user) => {
    const j = await _flw('banks/NG');
    const p = (await db.collection('premier_producers').doc(user.uid).get()).data() || {};
    res.json({ banks: (j.data || []).map(b => ({ code: b.code, name: b.name })).sort((a, b) => a.name.localeCompare(b.name)),
        saved: p.bank ? p.bank.accountName + ', account ending ' + p.bank.accountNumber.slice(-4) : '' });
});
_premierRoute('post', '/api/premier/payout-details', false, async (req, res, db, user, boss) => {
    if (await _producerStatus(db, user.uid, boss) !== 'approved') return res.status(403).json({ error: 'Your producer account is not approved yet.' });
    const code = String((req.body || {}).bankCode || ''), number = String((req.body || {}).accountNumber || '');
    if (!/^\w{3,12}$/.test(code) || !/^\d{10}$/.test(number)) return res.status(400).json({ error: 'Choose a bank and enter the 10-digit account number.' });
    const j = await _flw('accounts/resolve', { account_number: number, account_bank: code });
    if (j.status !== 'success') return res.status(400).json({ error: 'The bank could not confirm that account.' });
    const bank = { bankCode: code, accountNumber: number, accountName: j.data.account_name, at: Date.now() };
    await db.collection('premier_producers').doc(user.uid).set({ bank }, { merge: true });
    res.json({ saved: bank.accountName + ', account ending ' + number.slice(-4) });
});
// Monthly payouts (2026-12-30; supersedes paying per film when its term ends). Each finished Lagos month is worked
// out once and frozen in premier_months: 70% of that month's rentals, plus PREMIER_PASS_SHARE % of that month's
// Pass money split by each film's share of views on Pass films. Balance = frozen months minus payouts.
const FIRST_MONTH = '2026-12', MINIMUM = 5000;
const monthOf = t => new Date(t + 3600000).toISOString().slice(0, 7);
const nextMonth = m => { const d = new Date(m + '-01T00:00:00Z'); d.setUTCMonth(d.getUTCMonth() + 1); return d.toISOString().slice(0, 7); };
const passShare = () => Math.min(100, Math.max(0, Number(process.env.PREMIER_PASS_SHARE) || 0));
async function _months(db) {
    const out = [];
    let all = null;
    for (let month = FIRST_MONTH; month < monthOf(Date.now()); month = nextMonth(month)) {
        const ref = db.collection('premier_months').doc(month);
        let doc = (await ref.get()).data();
        if (!doc) {
            if (!all) {
                const [b, f, st] = await Promise.all([db.collection('premier_purchases').get(), db.collection('premier_movies').get(), db.collection('premier_stats').get()]);
                all = { buys: b.docs.map(d => d.data()), films: f.docs.map(d => d.data()), stats: Object.fromEntries(st.docs.map(d => [d.id, d.data()])) };
            }
            const earned = {}, add = (uid, n) => { earned[uid] = (earned[uid] || 0) + n; };
            const owner = Object.fromEntries(all.films.map(f => [String(f.id), f.uid]));
            let passMoney = 0;
            for (const p of all.buys) {
                if (monthOf(p.expiresAt - (p.type === 'sub' ? 30 * 24 : 48) * 3600000) !== month) continue;
                if (p.type === 'sub') passMoney += Number(p.amount) || 0;
                else if (owner[String(p.movieId)]) add(owner[String(p.movieId)], (Number(p.amount) || 0) * 0.7);
            }
            const views = all.films.filter(f => f.tier === 'subscription').map(f => ({ uid: f.uid,
                n: Object.entries((all.stats[String(f.id)] || {}).days || {}).reduce((t, [d, v]) => t + (d.startsWith(month) ? v.views || 0 : 0), 0) }));
            const total = views.reduce((t, v) => t + v.n, 0);
            if (total) for (const v of views) if (v.n) add(v.uid, passMoney * passShare() / 100 * v.n / total);
            for (const uid in earned) earned[uid] = Math.floor(earned[uid]);
            doc = { month, earned, passMoney, passShare: passShare(), at: Date.now() };
            await ref.set(doc);
        }
        out.push(doc);
    }
    return out;
}
async function _balance(db, uid, months) {
    const paid = await db.collection('premier_payouts').where('uid', '==', uid).get();
    return months.reduce((t, m) => t + (m.earned[uid] || 0), 0) -
        paid.docs.map(d => d.data()).filter(p => p.state !== 'failed').reduce((t, p) => t + (p.amount || 0), 0);
}
// below the minimum is carried forward; a producer with no film left showing gets the remainder (bank floor ₦100)
async function _payable(db, uid, balance) {
    if (balance >= MINIMUM) return true;
    if (balance < 100) return false;
    return !(await db.collection('premier_movies').where('uid', '==', uid).get()).docs.some(d => d.data().status === 'approved');
}
// money routes: full admins only (not enrolled reviewers, and never on the admin@empyrean.com address alone)
async function _payer(db, user) {
    return user.admin === true || (user.email === 'chiefadmin@empyreanhumanitarianfoundation.com') ||
        ((await db.collection('users').doc(user.uid).get()).data() || {}).isAdmin === true;
}
_premierRoute('get', '/api/admin/premier-payouts', true, async (req, res, db, user) => {
    if (!await _payer(db, user)) return res.status(403).json({ error: 'Admin accounts only.' });
    const months = await _months(db), month = monthOf(Date.now());
    const uids = [...new Set(months.flatMap(m => Object.keys(m.earned)))];
    const list = [];
    for (const uid of uids) {
        const amount = await _balance(db, uid, months);
        const last = (await db.collection('premier_payouts').doc(uid + '_' + month).get()).data();
        const open = (await db.collection('premier_payouts').where('uid', '==', uid).get()).docs.map(d => d.data()).find(p => p.state === 'check' || p.state === 'processing');
        if (amount <= 0 && !open) continue;
        const p = (await db.collection('premier_producers').doc(uid).get()).data() || {};
        list.push({ uid, producer: p.studio || p.name || uid, amount, account: p.bank ? p.bank.accountName + ' (…' + p.bank.accountNumber.slice(-4) + ')' : '',
            ready: !!p.bank && (!last || last.state === 'failed') && await _payable(db, uid, amount),
            note: open ? open.state + ': ' + (open.note || open.reference || '') : last ? last.state + (last.note ? ': ' + last.note : '') : '' });
    }
    res.json({ list, passShare: passShare() });
});
_premierRoute('post', '/api/admin/premier-payouts/:uid', true, async (req, res, db, user) => {
    if (!await _payer(db, user)) return res.status(403).json({ error: 'Admin accounts only.' });
    const uid = String(req.params.uid), amount = await _balance(db, uid, await _months(db));
    if (!await _payable(db, uid, amount)) return res.status(400).json({ error: 'Nothing payable yet. Amounts under ₦5,000 are carried forward.' });
    const bank = ((await db.collection('premier_producers').doc(uid).get()).data() || {}).bank;
    if (!bank) return res.status(400).json({ error: 'The producer has not added bank details.' });
    const key = uid + '_' + monthOf(Date.now()), ref = db.collection('premier_payouts').doc(key);
    const attempt = await db.runTransaction(async tx => { // claim first, so two taps cannot pay twice
        const old = (await tx.get(ref)).data();
        if (old && old.state !== 'failed') return 0;
        const n = old ? old.attempt + 1 : 1;
        tx.set(ref, { uid, amount, attempt: n, state: 'processing', by: user.email || user.uid, at: Date.now() });
        return n;
    });
    if (!attempt) return res.status(409).json({ error: 'Already paid this month or being processed. Check your Flutterwave dashboard.' });
    const reference = 'premier-payout-' + key + '-' + attempt;
    let j;
    try {
        j = await _flw('transfers', { account_bank: bank.bankCode, account_number: bank.accountNumber, amount, currency: 'NGN', debit_currency: 'NGN', reference, narration: 'Empyrean Premier earnings' });
    } catch (e) { // unknown outcome: never retry automatically
        await ref.update({ state: 'check', reference, note: 'No answer. Look for ' + reference + ' in Flutterwave before doing anything.' });
        return res.status(502).json({ error: 'No answer from Flutterwave. Check your dashboard before paying again.' });
    }
    if (j.status !== 'success') {
        await ref.update({ state: 'failed', reference, note: String(j.message || 'Transfer refused').slice(0, 200) });
        return res.status(400).json({ error: String(j.message || 'Transfer refused') });
    }
    await ref.update({ state: 'sent', reference, transferId: (j.data || {}).id || null });
    res.json({ state: 'sent' });
});

app.post('/api/premier/upload-sign', async (req, res) => {
    const admin = _getAdmin();
    if (!admin) return res.status(503).json({ error: 'Server not configured' });
    const user = await _premierUser(admin, req).catch(() => null);
    if (!user) return res.status(401).json({ error: 'Please sign in to upload.' });
    const udb = admin.firestore();
    const urec = (await udb.collection('users').doc(user.uid).get()).data() || {};
    const boss = await _enrolledAdmin(udb, user) || urec.isAdmin === true || user.admin === true || ['chiefadmin@empyreanhumanitarianfoundation.com', 'admin@empyrean.com'].includes(user.email);
    if (await _producerStatus(udb, user.uid, boss) !== 'approved') return res.status(403).json({ error: 'Your producer account is not approved yet.' });
    if (!_cldOn()) return res.json({ off: true });
    const id = Number(req.body && req.body.id);
    if (!id) return res.status(400).json({ error: 'Missing movie id' });
    const params = { public_id: 'premier/' + user.uid + '/' + id, timestamp: Math.floor(Date.now() / 1000), type: 'authenticated' };
    const signature = _cldSha1(Object.keys(params).sort().map(k => k + '=' + params[k]).join('&'), 'hex');
    res.json({ url: 'https://api.cloudinary.com/v1_1/' + _cldName() + '/video/upload',
        fields: Object.assign(params, { api_key: process.env.CLOUDINARY_API_KEY, signature }) });
});

app.get('/api/premier/video/:id', async (req, res) => {
    const admin = _getAdmin();
    if (!admin) return res.status(503).json({ error: 'Server not configured' });
    let isBoss = false;
    try {
        const db = admin.firestore();
        const id = String(Number(req.params.id));
        const movie = (await db.collection('premier_movies').doc(id).get()).data();
        if (!movie) return res.status(404).json({ error: 'Movie not found' });
        const user = await _premierUser(admin, req);
        const uid = user && user.uid;
        isBoss = !!user && (user.admin === true || ['chiefadmin@empyreanhumanitarianfoundation.com', 'admin@empyrean.com'].includes(user.email));
        let allowed = movie.status === 'approved' && movie.tier === 'free';
        if (!allowed && uid) {
            const me = (await db.collection('users').doc(uid).get()).data() || {};
            // same admins as the Firestore rules
            allowed = uid === movie.uid || await _enrolledAdmin(db, user) || me.isAdmin === true || user.admin === true ||
                ['chiefadmin@empyreanhumanitarianfoundation.com', 'admin@empyrean.com'].includes(user.email);
            if (!allowed && (movie.status === 'approved' || movie.status === 'ended')) { // a paid 48h rental outlives the term
                const buys = await db.collection('premier_purchases').where('uid', '==', uid).get();
                allowed = buys.docs.some(s => {
                    const p = s.data();
                    return p.expiresAt > Date.now() && (movie.tier === 'subscription' ? p.type === 'sub' : p.type === 'rent' && p.movieId === Number(id));
                });
            }
        }
        if (!allowed) return res.status(403).json({ error: 'Rent this movie or get Premier Pass to watch.' });
        const file = (await db.collection('premier_videos').doc(id).get()).data();
        if (!file) return movie.videoUrl ? res.json({ url: movie.videoUrl }) : res.status(404).json({ error: 'No video file' });
        if (file.uid !== movie.uid || !['premier/', 'uploads/'].some(d => String(file.path).startsWith(d + movie.uid + '/'))) return res.status(400).json({ error: 'Invalid video record' });
        if (file.bucket === 'cloudinary') {
            if (!_cldOn()) return res.status(404).json({ error: 'This test upload is not available. Please upload it again.' });
            const asset = file.path + '.' + (file.format || 'mp4');
            return res.set('Cache-Control', 'no-store').json({ url: 'https://res.cloudinary.com/' + _cldName() +
                '/video/authenticated/s--' + _cldSha1(asset, 'base64url').slice(0, 8) + '--/' + asset });
        }
        const [url] = await admin.storage().bucket(file.bucket).file(file.path)
            .getSignedUrl({ action: 'read', expires: Date.now() + 6 * 3600000 });
        res.set('Cache-Control', 'no-store').json({ url });
    } catch (err) {
        console.error('[Premier video]', err.code || '', err.message);
        res.status(500).json({ error: isBoss ? 'Server error: ' + String(err.message).slice(0, 200) : 'Could not open this video' });
    }
});
// Share links: WhatsApp and other apps read these tags to build the preview card. People are sent on to the film.
async function _sharedFilm(req) {
    const admin = _getAdmin();
    if (!admin) return null;
    const m = (await admin.firestore().collection('premier_movies').doc(String(Number(req.params.id))).get()).data();
    return m && m.status === 'approved' ? m : null;
}
const _esc = s => String(s || '').replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
app.get('/api/premier/share/:id', async (req, res) => {
    try {
        const m = await _sharedFilm(req);
        if (!m) return res.redirect('/');
        const id = Number(req.params.id);
        const base = 'https://' + req.get('host');
        const poster = String(m.poster || '');
        const image = /^https:\/\//.test(poster) ? poster : poster.startsWith('data:image/jpeg;base64,') ? base + '/api/premier/poster/' + id : base + '/logo.png';
        const title = _esc(m.title + ' | Empyrean Premier');
        const desc = _esc(String(m.desc || 'Watch on Empyrean Premier').slice(0, 160));
        const go = '/?premier=' + id;
        // preview robots stay on this page (following the redirect would give them the home page's card)
        const robot = /facebookexternalhit|facebot|meta-external|twitterbot|whatsapp|telegrambot|linkedinbot|slackbot|discordbot|tiktok|bytespider|instagram.*bot/i.test(req.get('user-agent') || '');
        const refresh = robot ? '' : `<meta http-equiv="refresh" content="0;url=${go}">`;
        res.set({ 'Cache-Control': 'public, max-age=300', Vary: 'User-Agent' }).type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>${title}</title>
<meta property="og:type" content="video.movie">
<meta property="og:site_name" content="Empyrean Premier">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${desc}">
<meta property="og:image" content="${_esc(image)}">
<meta property="og:url" content="${base}/api/premier/share/${id}">
<meta property="og:image:alt" content="${title}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${title}">
<meta name="twitter:description" content="${desc}">
<meta name="twitter:image" content="${_esc(image)}">
${refresh}
</head><body><a href="${go}">Watch ${title}</a></body></html>`);
    } catch (e) {
        console.error('[Premier share]', e.message);
        res.redirect('/');
    }
});
app.get('/api/premier/poster/:id', async (req, res) => {
    try {
        const m = await _sharedFilm(req);
        const data = m && /^data:image\/jpeg;base64,(.+)$/.exec(m.poster || '');
        if (!data) return res.status(404).end();
        res.set({ 'Cache-Control': 'public, max-age=86400', 'Cross-Origin-Resource-Policy': 'cross-origin' }).type('jpeg').send(Buffer.from(data[1], 'base64'));
    } catch (e) {
        res.status(500).end();
    }
});

};