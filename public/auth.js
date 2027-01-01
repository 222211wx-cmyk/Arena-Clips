/* Sign-in, sign-up, forgotten password and device check: the GDNA Arena screens, same account system.
   It is a layer over the current page (never a reload), so whatever is underneath, the chosen file included, stays. */
(function () {
  var GDNA_ERRORS = {
    INVALID_CREDENTIALS: 'E-mail ou mot de passe incorrect.', EMAIL_INVALID: 'Saisissez une adresse e-mail valide.', EMAIL_TAKEN: 'Cet e-mail est déjà inscrit. Connectez-vous.',
    PASSWORD_WEAK: 'Le mot de passe doit contenir au moins 8 caractères.', NAME_INVALID: 'Écrivez votre nom complet (3 caractères minimum)',
    EMAIL_SEND_FAILED: 'Impossible d’envoyer l’e-mail. Réessayez dans un instant.', CHANNEL_UNAVAILABLE: 'L’envoi d’e-mail est indisponible pour le moment.',
    RESET_INVALID: 'Cette demande a expiré. Recommencez.', OTP_INVALID: 'Code incorrect.', OTP_EXPIRED: 'Code expiré. Demandez-en un nouveau.',
    OTP_TOO_SOON: 'Attendez une minute avant de demander un autre code.', OTP_LIMIT: 'Trop de codes demandés. Réessayez plus tard.',
    OTP_ATTEMPTS: 'Trop d’essais. Demandez un nouveau code.', DELIVERY_FAILED: 'Le code n’a pas pu être envoyé. Choisissez un autre canal.',
    TOO_MANY_ATTEMPTS: 'Trop de tentatives. Attendez 15 minutes.', NETWORK: 'Problème réseau. Vérifiez votre connexion.', SERVER_ERROR: 'Une erreur est survenue. Réessayez.',
  };
  var el = null, cfg = null;
  var FIELD = 'h-11 w-full rounded-md border border-[#3a3118] bg-black px-3 text-base text-white outline-none focus:border-[#d4af37]';
  var GOLD = 'h-12 w-full rounded-md bg-[#d4af37] text-sm font-bold text-black disabled:opacity-50';
  var LINE = 'h-11 w-full rounded-md border border-[#3a3118] bg-black text-sm font-semibold text-white';
  var LINK = 'w-full py-2 text-sm text-neutral-200 underline-offset-4 hover:underline';
  var label = function (id, t) { return '<label for="' + id + '" class="mb-1.5 block text-sm font-medium">' + t + '</label>'; };
  var input = function (id, t, type, auto, extra) { return '<div>' + label(id, t) + '<input id="' + id + '" type="' + type + '" autocomplete="' + auto + '" ' + (extra || '') + ' class="' + FIELD + '"></div>'; };
  var secret = function (id, t, auto, ph) { return '<div>' + label(id, t) + '<div class="relative"><input id="' + id + '" type="password" autocomplete="' + auto + '" placeholder="' + (ph || '') + '" class="' + FIELD + ' pr-12"><button type="button" data-eye="' + id + '" aria-label="Afficher le mot de passe" class="absolute right-1 top-1/2 flex h-9 w-9 -translate-y-1/2 items-center justify-center text-neutral-400"><i data-lucide="eye" class="h-5 w-5"></i></button></div></div>'; };

  function close() { if (el) { el.remove(); el = null; } }
  function isOpen() { return !!el; }

  /* o: { view, source, resetToken, onDone(result), onClose() } */
  function open(o) {
    close();
    var view = o.view || 'login-choice', resetToken = o.resetToken || '', challenge = null, channels = [], sent = false, keep = { 'auth-email': o.email || '' };
    el = document.createElement('div');
    el.id = 'auth'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true'); el.setAttribute('aria-label', 'Connexion');
    el.style.cssText = 'position:fixed;inset:0;z-index:10050;background:#000;overflow-y:auto';
    el.className = 'text-white font-sans';
    document.body.appendChild(el);
    if (!cfg) fetch('/api/config').then(function (r) { return r.json(); }).then(function (c) { cfg = c; }).catch(function () {});

    function post(path, body) {
      return fetch('/api/auth/' + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
        .catch(function () { throw { code: 'NETWORK' }; })
        .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok) throw { code: j.code, message: j.error }; return j; }); });
    }
    function $(s) { return el.querySelector(s); }
    function fail(e) { var box = $('#auth-err'); if (box) box.textContent = GDNA_ERRORS[e.code] || e.message || GDNA_ERRORS.SERVER_ERROR; }
    function busy(on) { el.querySelectorAll('button[type=submit],button[data-ch]').forEach(function (b) { b.disabled = on; }); }
    function run(p) { busy(true); $('#auth-err').textContent = ''; p.catch(fail).then(function () { if (el) busy(false); }); }
    function finish(r) {
      if (r.status === 'device_verification') { challenge = { id: r.challengeId }; channels = r.channels || []; sent = false; return go('device'); }
      close(); o.onDone(r);
    }
    function go(v) { el.querySelectorAll('input[id]').forEach(function (i) { if (i.type !== 'password') keep[i.id] = i.value; }); view = v; paint(); }

    function paint(notice) {
      var title = { 'login-choice': 'Bon retour', 'login-email': 'Bon retour', signup: 'Créez votre compte', forgot: 'Réinitialiser le mot de passe', 'forgot-new': 'Choisissez un nouveau mot de passe', device: 'Vérifier cet appareil' }[view];
      var back = view === 'login-email' || view === 'forgot' || view === 'device' || view === 'forgot-new';
      var body = '';
      if (view === 'login-choice') body = '<button type="button" id="auth-google" class="' + GOLD + '">Continuer avec Google</button><button type="button" data-go="login-email" class="' + LINE + '">Continuer avec l’e-mail</button><button type="button" data-go="forgot" class="' + LINK + '">Mot de passe oublié ?</button><button type="button" data-go="signup" class="' + LINK + '">Nouveau ? Inscrivez-vous</button>';
      if (view === 'login-email') body = '<form class="space-y-4" novalidate>' + input('auth-email', 'E-mail ou nom d’utilisateur', 'text', 'username', 'autocapitalize="none"') + secret('auth-pass', 'Mot de passe', 'current-password') + '<button type="submit" class="' + GOLD + '">Se connecter</button></form><button type="button" data-go="forgot" class="' + LINK + '">Mot de passe oublié ?</button><button type="button" data-go="signup" class="' + LINK + '">Nouveau ? Inscrivez-vous</button>';
      if (view === 'signup') body = '<form class="space-y-4" novalidate>' + input('auth-name', 'Nom complet', 'text', 'name', 'maxlength="40"') + input('auth-email', 'E-mail', 'email', 'email', 'inputmode="email"') + secret('auth-pass', 'Mot de passe', 'new-password', '8 caractères minimum') + '<button type="submit" class="' + GOLD + '">Créer mon compte</button></form><button type="button" data-go="login-email" class="' + LINK + '">Déjà inscrit ? Connectez-vous</button>';
      if (view === 'forgot') body = '<form class="space-y-4" novalidate><p class="text-sm text-neutral-400">Saisissez votre e-mail, nous vous enverrons un lien de réinitialisation.</p>' + input('auth-email', 'E-mail', 'email', 'email') + '<button type="submit" class="' + GOLD + '">M’envoyer un lien par e-mail</button></form>';
      if (view === 'forgot-new') body = '<form class="space-y-4" novalidate>' + secret('auth-pass', 'Nouveau mot de passe', 'new-password', '8 caractères minimum') + '<button type="submit" class="' + GOLD + '">Enregistrer</button></form>';
      if (view === 'device') body = sent
        ? '<form class="space-y-4" novalidate><p class="text-sm text-neutral-400">Saisissez le code à 6 chiffres envoyé à <span data-notr></span>.</p><p class="text-sm text-neutral-400">Le code est valable 10 minutes.</p>' + input('auth-code', 'Code', 'text', 'one-time-code', 'inputmode="numeric" maxlength="6"') + '<button type="submit" class="' + GOLD + '">Vérifier</button></form>'
        : '<p class="text-sm text-neutral-400">Comment voulez-vous recevoir votre code ?</p>' + channels.map(function (c, i) { return '<button type="button" data-ch="' + i + '" class="' + LINE + '">' + ({ sms: 'SMS', whatsapp: 'WhatsApp', email: 'E-mail' }[c.channel] || '') + ' <span class="text-neutral-400" data-notr></span></button>'; }).join('');
      el.innerHTML = '<div class="mx-auto flex min-h-full w-full max-w-md flex-col justify-center gap-4 px-4 py-6">' +
        '<div class="flex items-center justify-between"><button type="button" id="auth-back" class="h-10 rounded-full border border-[#3a3118] px-4 text-sm' + (back ? '' : ' invisible') + '">‹ Retour</button><button type="button" id="auth-x" aria-label="Fermer" class="h-10 w-10 rounded-full border border-[#3a3118]">✕</button></div>' +
        '<h1 class="text-center text-2xl font-black uppercase tracking-[0.15em]" data-notr style="background:linear-gradient(135deg,#C9A84C,#FFE066 40%,#C9A84C 60%,#A67C2E);-webkit-background-clip:text;background-clip:text;color:transparent">' + (o.source === 'hassania-agadir' ? 'HASSANIA AGADIR' : 'ARENA QAISYPRO') + '</h1>' +
        '<div class="space-y-4 rounded-2xl border border-[#2a2412] bg-[#070707] p-6"><h2 class="text-xl font-bold">' + title + '</h2>' +
        '<p id="auth-note" role="status" class="rounded-md bg-[#2a2412] p-2 text-sm' + (notice ? '' : ' hidden') + '">' + (notice || '') + '</p>' +
        '<p id="auth-err" role="alert" class="min-h-[20px] text-sm text-red-400"></p>' + body + '</div></div>';
      for (var id in keep) { var f = $('#' + id); if (f) f.value = keep[id]; }
      el.querySelectorAll('[data-go]').forEach(function (b) { b.onclick = function () { go(b.dataset.go); }; });
      el.querySelectorAll('[data-eye]').forEach(function (b) { b.onclick = function () { var i = $('#' + b.dataset.eye), show = i.type === 'password'; i.type = show ? 'text' : 'password'; b.setAttribute('aria-label', show ? 'Masquer le mot de passe' : 'Afficher le mot de passe'); }; });
      el.querySelectorAll('[data-ch]').forEach(function (b) {
        var c = channels[+b.dataset.ch]; b.querySelector('span').textContent = c.masked;
        b.onclick = function () { run(post('device/send', { challengeId: challenge.id, channel: c.channel }).then(function (r) { challenge = { id: r.challengeId, masked: c.masked }; sent = true; paint(); })); };
      });
      if (view === 'device' && sent) el.querySelector('form span').textContent = challenge.masked;
      // Google sign-in is the shared screen, on this same domain; it brings the visitor back here.
      if ($('#auth-google')) $('#auth-google').onclick = function () {
        try { sessionStorage.setItem('origin_return', location.pathname + location.search); } catch (e) { /* private mode */ }
        location.assign('/z/login?origin_site=zenith');
      };
      $('#auth-x').onclick = function () { close(); if (o.onClose) o.onClose(); };
      $('#auth-back').onclick = function () { go(view === 'forgot-new' ? 'forgot' : 'login-choice'); };
      var form = el.querySelector('form');
      if (form) form.onsubmit = function (e) {
        e.preventDefault();
        var v = function (i) { var n = $('#' + i); return n ? n.value.trim() : ''; }, pass = $('#auth-pass') ? $('#auth-pass').value : '';
        if (view === 'login-email') { if (!v('auth-email') || !pass) return fail({ message: 'Saisissez votre e-mail et votre mot de passe.' }); run(post('login', { email: v('auth-email'), password: pass }).then(finish)); }
        else if (view === 'signup') {
          if (v('auth-name').length < 3) return fail({ code: 'NAME_INVALID' });
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v('auth-email'))) return fail({ code: 'EMAIL_INVALID' });
          if (pass.length < 8) return fail({ code: 'PASSWORD_WEAK' });
          run(post('signup', { name: v('auth-name'), email: v('auth-email'), password: pass, source: o.source }).then(finish));
        }
        else if (view === 'forgot') run(post('forgot', { email: v('auth-email'), source: o.source }).then(function () { paint('Si un compte utilise cet e-mail, un lien de réinitialisation vient d’être envoyé.'); }));
        else if (view === 'forgot-new') run(post('reset', { resetToken: resetToken, newPassword: pass }).then(function () { view = 'login-email'; paint('Mot de passe modifié. Connectez-vous avec le nouveau.'); }));
        else if (view === 'device') run(post('device/verify', { challengeId: challenge.id, code: v('auth-code') }).then(finish));
      };
      if (window.lucide) window.lucide.createIcons();
    }
    paint(o.notice);
  }
  window.ArenaAuth = { open: open, close: close, isOpen: isOpen };
})();
