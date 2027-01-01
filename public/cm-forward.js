// Added to the shared C&M page on zenith-royal.net (see gdna-shell.js). While something shared is waiting
// ("Forward to…" card), the chats and members are listed with an empty circle each: tick 1 to 5, send once.
(function () {
  'use strict';
  var MAX = 5, panel = null, state = null;
  // the page's own direction says which language it is in
  var T = function (ar, fr) { return (document.querySelector('[dir=rtl]') ? ar : fr); };
  var el = function (id) { return document.querySelector('[data-testid=' + id + ']'); };
  function api(method, path, body) {
    return fetch('/z/api/' + path, { method: method, credentials: 'include', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok) throw new Error(j.error || 'Envoi impossible'); return j; }); });
  }
  function make(tag, css, text) { var n = document.createElement(tag); if (css) n.style.cssText = css; if (text) n.textContent = text; return n; }
  var GOLD = '#d4af37';
  var pill = 'border:1px solid ' + GOLD + ';border-radius:999px;background:transparent;color:' + GOLD + ';font-weight:800;padding:8px 14px;cursor:pointer';
  var input = 'min-width:0;flex:1;border:1px solid #444;border-radius:999px;background:#171717;color:#fff;padding:10px 14px;font-size:14px;outline:none';

  function close() { if (panel) panel.remove(); panel = null; state = null; }
  function place() {
    var card = el('incoming-share'), bar = el('amis-tabbar');
    if (!panel || !card || !bar) return;
    var box = card.parentElement;
    while (box.parentElement && !/auto|scroll/.test(getComputedStyle(box).overflowY)) box = box.parentElement;
    var top = box.getBoundingClientRect().top;
    panel.style.top = top + 'px';
    panel.style.height = Math.max(0, bar.getBoundingClientRect().top - top) + 'px';
  }

  function mount(text) {
    var me = state = { text: text, chosen: new Map(), chats: [], members: [], busy: false, seq: 0 };
    panel = make('div', 'position:fixed;left:0;right:0;max-width:860px;margin:0 auto;z-index:60;display:flex;flex-direction:column;background:#0a0a0a;color:#fff');
    panel.id = 'cmf';
    var head = make('div', 'padding:8px 12px;border-bottom:1px solid #222');
    var line = make('div', 'display:flex;align-items:center;gap:8px');
    var title = make('b', 'flex:1;color:' + GOLD, T('إرسال إلى… (من 1 إلى ', 'Envoyer à… (1 à ') + MAX + ')');
    var actus = make('button', pill, 'Actus'), cancel = make('button', pill, '✕');
    actus.type = cancel.type = 'button'; cancel.setAttribute('aria-label', T('إلغاء', 'Annuler')); cancel.id = 'cmf-x'; actus.id = 'cmf-actus';
    // the card's own two buttons stay available
    actus.onclick = function () { var b = el('incoming-share-post'); close(); if (b) b.click(); };
    cancel.onclick = function () { var b = el('incoming-share-cancel'); close(); if (b) b.click(); };
    line.append(title, actus, cancel);
    // a shared video can also be published on my own profile (the app's picker, outside C&M)
    if (/https:\/\/cdn\.gdnaarena\.app\/\S+\.(mp4|mov|webm|m4v|mkv)(?=\s|$)/i.test(text)) {
      var mine = make('button', pill, 'Ma page'); mine.type = 'button'; mine.id = 'cmf-page';
      mine.onclick = function () { var b = el('incoming-share-cancel'); close(); if (b) b.click(); location.assign('/?share_page=' + encodeURIComponent(text)); };
      line.insertBefore(mine, actus);
    }
    var shared = make('div', 'margin:6px 0;color:#bbb;font-size:12px;max-height:34px;overflow:hidden;word-break:break-all', text);
    shared.dir = 'auto';
    var search = make('input', input + ';width:100%;box-sizing:border-box'); search.type = 'search'; search.placeholder = T('بحث…', 'Rechercher…'); search.id = 'cmf-q';
    head.append(line, shared, search);
    var list = make('div', 'flex:1;min-height:0;overflow-y:auto;padding:4px 8px'); list.id = 'cmf-list';
    var foot = make('div', 'border-top:1px solid #222;padding:8px 12px');
    var error = make('div', 'color:#f87171;font-size:12px'); error.setAttribute('role', 'alert');
    var row = make('div', 'display:flex;align-items:center;gap:8px');
    var note = make('input', input); note.placeholder = T('أضف رسالة…', 'Ajouter un message…');
    var send = make('button', 'width:46px;height:46px;flex-shrink:0;border:0;border-radius:50%;background:' + GOLD + ';color:#000;font-size:18px;font-weight:900;cursor:pointer', '➤');
    send.type = 'button'; send.id = 'cmf-send'; send.setAttribute('aria-label', T('إرسال', 'Envoyer'));
    var who = make('div', 'color:#999;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-height:16px'); who.id = 'cmf-who';
    row.append(note, send); foot.append(error, row, who);
    panel.append(head, list, foot);
    document.body.appendChild(panel);
    place();

    function rows() {
      var q = search.value.trim().toLowerCase();
      var chats = me.chats.filter(function (p) { return p.name.toLowerCase().indexOf(q) >= 0; });
      var known = {}; me.chats.forEach(function (p) { known[p.key] = 1; });
      return chats.concat(me.members.filter(function (p) { return !known[p.key] && p.name.toLowerCase().indexOf(q) >= 0; }));
    }
    function draw() {
      list.textContent = '';
      rows().forEach(function (p) {
        var on = me.chosen.has(p.key);
        var b = make('button', 'display:flex;width:100%;align-items:center;gap:12px;border:0;border-bottom:1px solid #1c1c1c;background:' + (on ? '#1c1a10' : 'transparent') + ';color:#fff;padding:9px 6px;cursor:pointer;text-align:start');
        b.type = 'button'; b.setAttribute('role', 'checkbox'); b.setAttribute('aria-checked', String(on));
        b.append(
          make('span', 'width:42px;height:42px;flex-shrink:0;border-radius:50%;background:' + GOLD + ';color:#000;display:flex;align-items:center;justify-content:center;font-weight:900', p.name.charAt(0).toUpperCase()),
          make('b', 'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:14px', p.name),
          make('span', 'width:24px;height:24px;flex-shrink:0;box-sizing:border-box;border-radius:50%;border:2px solid ' + (on ? GOLD : '#666') + ';background:' + (on ? GOLD : 'transparent') + ';color:#000;font-weight:900;display:flex;align-items:center;justify-content:center', on ? '✓' : ''));
        b.onclick = function () {
          if (me.busy) return;
          error.textContent = '';
          if (on) me.chosen.delete(p.key);
          else if (me.chosen.size >= MAX) error.textContent = T('الحد الأقصى: ' + MAX, MAX + ' destinataires au maximum');
          else me.chosen.set(p.key, p);
          draw();
        };
        list.appendChild(b);
      });
      send.disabled = me.busy || !me.chosen.size; send.style.opacity = send.disabled ? '.4' : '1';
      who.textContent = Array.from(me.chosen.values()).map(function (p) { return p.name; }).join(', ');
    }
    function find() {
      var mine = ++me.seq;
      api('GET', 'citizens?limit=50&search=' + encodeURIComponent(search.value.trim())).then(function (j) {
        if (mine !== me.seq || me !== state) return;
        me.members = (j.citizens || []).filter(function (c) { return c.username !== me.self; }).map(function (c) { return { key: 'u:' + c.username, name: c.username }; });
        draw();
      }).catch(function () { /* the chats stay listed */ });
    }
    var timer; search.oninput = function () { clearTimeout(timer); timer = setTimeout(find, 250); draw(); };
    function sendOne(p, extra, video) {
      var room = p.room ? Promise.resolve(p.room) : api('POST', 'messages/rooms', { type: 'direct', targetUsername: p.name }).then(function (j) { return j.room.id; });
      return room.then(function (id) {
        var path = 'messages/rooms/' + id + '/send';
        return api('POST', path, video ? { content: me.text, type: 'video', videoUrl: video } : { content: me.text, type: 'text' })
          .then(function () { if (extra) return api('POST', path, { content: extra, type: 'text' }); });
      });
    }
    send.onclick = function () {
      if (me.busy || !me.chosen.size) return;
      me.busy = true; error.textContent = ''; draw();
      var extra = note.value.trim(), video = '', failed = '';
      // a public clip left for us by the share button plays inside the chat
      try { var v = JSON.parse(sessionStorage.getItem('arena.shareVideo')); if (v && v.text === me.text) video = v.video; } catch (e) { /* none */ }
      Array.from(me.chosen.values()).reduce(function (chain, p) {
        return chain.then(function () { return sendOne(p, extra, video).then(function () { me.chosen.delete(p.key); }, function (e) { failed = p.name + ' : ' + e.message; }); });
      }, Promise.resolve()).then(function () {
        me.busy = false;
        // whoever did not get it stays ticked, so one more press retries only them
        if (failed) { error.textContent = failed; return draw(); }
        try { sessionStorage.removeItem('gdna.incomingShare'); sessionStorage.removeItem('arena.shareVideo'); } catch (e) { /* private mode */ }
        location.replace('/z/messages/');
      });
    };
    draw();
    api('GET', 'auth/me').catch(function () { return {}; }).then(function (j) {
      me.self = (j.user || j).username;
      return api('GET', 'messages/rooms');
    }).then(function (j) {
      if (me !== state) return;
      me.chats = (j.rooms || []).filter(function (r) { return !r.blocked; }).map(function (r) {
        var other = (r.members || []).filter(function (m) { return m.username !== me.self; })[0];
        var name = r.type === 'group' ? r.name || 'Groupe' : other && other.username;
        return name && { key: r.type === 'group' ? 'r:' + r.id : 'u:' + name, name: name, room: r.id };
      }).filter(Boolean);
      draw();
    }).catch(function () { /* members are still listed */ }).then(find);
  }

  function check() {
    var card = el('incoming-share');
    if (!card) return close();
    if (panel) return place();
    var p = card.querySelector('p[dir=auto]'), text = '';
    try { text = sessionStorage.getItem('gdna.incomingShare') || ''; } catch (e) { /* private mode */ }
    text = text || (p && p.textContent) || '';
    if (text) mount(text);
  }
  new MutationObserver(function () { check(); }).observe(document.body, { childList: true, subtree: true });
  addEventListener('resize', place);
  check();
})();
