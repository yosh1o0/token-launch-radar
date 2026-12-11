// Token Launch Radar dashboard. Reads window.RADAR (data.js, written by main.ts beside
// dashboard/) and renders the ranked board, filters and a per-protocol detail view with the
// model's decomposition, its traded peers and the farm plan. No network: all data is local.
(function () {
  'use strict';
  var D = window.RADAR;
  var app = document.getElementById('app');
  if (!D || !app) return;

  var state = { q: '', category: 'all', chain: 'all', tier: 'all', sort: 'implied', showAll: false };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function money(n) {
    if (n == null || !isFinite(n)) return 'n/a';
    if (Math.abs(n) >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (Math.abs(n) >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
    if (Math.abs(n) >= 1e3) return '$' + Math.round(n / 1e3) + 'K';
    return '$' + Math.round(n);
  }
  function pct(n) {
    if (n == null || !isFinite(n)) return '<span class="flat">n/a</span>';
    var cls = n > 0.05 ? 'up' : n < -0.05 ? 'down' : 'flat';
    return '<span class="' + cls + '">' + (n > 0 ? '+' : '') + n.toFixed(1) + '%</span>';
  }
  function age(days) {
    if (days == null) return 'unknown';
    if (days >= 365) return (days / 365).toFixed(1) + ' yrs';
    return days + ' days';
  }
  function mult(n) { return 'x' + n.toFixed(2); }
  function tierBadge(tier) {
    var label = tier === 'watchlist' ? 'Watchlist' : tier === 'early' ? 'Early' : 'Flagged';
    return '<span class="badge b-' + tier + '">' + label + '</span>';
  }

  var categories = [], chains = [];
  D.rows.forEach(function (r) {
    if (r.category && categories.indexOf(r.category) < 0) categories.push(r.category);
    r.chains.forEach(function (c) { if (chains.indexOf(c) < 0) chains.push(c); });
  });
  categories.sort(); chains.sort();
  var maxImplied = D.rows.length ? D.rows[0].implied_value_usd : 1;

  function parseHash() {
    var h = location.hash.replace(/^#/, '');
    var qAt = h.indexOf('?');
    var path = qAt >= 0 ? h.slice(0, qAt) : h;
    var params = new URLSearchParams(qAt >= 0 ? h.slice(qAt + 1) : '');
    return { path: path, params: params };
  }

  function header() {
    var v = D.model.validation;
    return '' +
    '<div class="hero"><div>' +
      '<div class="eyebrow">Token Launch Radar &middot; snapshot ' + esc(D.as_of) + '</div>' +
      '<h1>Which pre-token protocol <span class="thin">is worth farming next?</span></h1>' +
      '<p class="sub">Every protocol that <b>records no token yet</b> and is not a wrapped, staked or bridged ' +
      'product of one that trades, ranked by what its launch would plausibly be worth. The value model is ' +
      '<b>fitted on the ' + D.model.comps_n + ' protocols in the same snapshot that already trade</b> — not a flat ' +
      'multiple of TVL — and every row carries a concrete farm plan. Click any protocol for its decomposition.</p>' +
    '</div><div class="radar" aria-hidden="true"><i></i><i></i><i></i></div></div>' +
    '<div class="stats">' +
      stat('Protocols ranked', D.board_size, D.tier_counts.watchlist + ' watchlist &middot; ' + D.tier_counts.early + ' early &middot; ' + D.tier_counts.flagged + ' flagged') +
      stat('Watchlist covered', D.tier_counts.watchlist + ' / ' + D.watchlist_size, 'every slug at or above the ' + money(D.floor_usd) + ' floor') +
      stat('Total implied value', money(D.total_implied_usd), 'sum of point estimates, before any band') +
      stat('Model check (leave-one-out)', 'x' + Math.pow(10, v.loo_median_log_err).toFixed(2), 'median error vs x' + Math.pow(10, v.flat_median_log_err).toFixed(2) + ' for flat 0.25 x TVL') +
    '</div>';
  }
  function stat(k, v, d) {
    return '<div class="stat"><div class="k">' + k + '</div><div class="v mono">' + v + '</div><div class="d">' + d + '</div></div>';
  }

  function methodology() {
    var m = D.model, v = m.validation;
    var cats = m.categories.filter(function (c) { return c.n >= 3; }).slice(0, 6);
    var catRows = cats.map(function (c) {
      var f = Math.pow(10, c.adj_log10);
      return '<tr><td>' + esc(c.category) + '</td><td class="mono">' + c.n + '</td>' +
        '<td class="mono ' + (f >= 1 ? 'pos' : 'neg') + '">' + mult(f) + '</td>' +
        '<td class="mono">&divide;/x ' + c.band_factor.toFixed(1) + '</td></tr>';
    }).join('');
    function vrow(label, share, cls, note) {
      return '<div class="vrow"><span>' + label + '</span><span class="vbar"><i class="' + cls + '" style="width:' +
        Math.round(share * 100) + '%"></i></span><span class="mono">' + Math.round(share * 100) + '% ' + note + '</span></div>';
    }
    return '<section class="method" aria-label="How the implied value is computed">' +
      '<h2>How the implied value is computed</h2>' +
      '<p>Traded protocols price TVL with diminishing returns: the fit across ' + m.comps_n + ' of them is ' +
      '<b>log<sub>10</sub>(mcap) = ' + m.intercept.toFixed(2) + ' + ' + m.slope.toFixed(2) + ' &middot; log<sub>10</sub>(TVL)</b>, ' +
      'so doubling TVL multiplies value by about ' + Math.pow(2, m.slope).toFixed(2) + ', not 2. Each protocol then gets its ' +
      'category\'s shrunk median residual, a damped momentum term, a maturity term and a chain-breadth term. ' +
      'Above-floor protocols the watchlist excluded (usually a parent\'s product line) are flagged and haircut to 35%.</p>' +
      '<div class="formula">implied = 10^(' + m.intercept.toFixed(2) + ' + ' + m.slope.toFixed(2) + '&middot;log10(TVL) + category_adj) &times; momentum &times; maturity &times; breadth &times; tier</div>' +
      '<div class="method-grid"><div><h3>Validation on traded protocols (leave-one-out)</h3>' +
        vrow('This model, within 3x', v.loo_within_3x, 'good', 'of actual mcap') +
        vrow('Flat 0.25 x TVL, within 3x', v.flat_within_3x, 'poor', 'of actual mcap') +
        vrow('This model, within 10x', v.loo_within_10x, 'good', 'of actual mcap') +
        '<p class="note">Median leave-one-out error is a factor of ' + Math.pow(10, v.loo_median_log_err).toFixed(2) +
        ' — honest uncertainty, which is why every row shows a band, not just a point. The band comes from the ' +
        'spread of the protocol\'s own category residuals.</p></div>' +
      '<div><h3>Category adjustments (traded comps)</h3>' +
        '<table class="mini"><thead><tr><th>Category</th><th>Comps</th><th>Adj.</th><th>Band</th></tr></thead><tbody>' +
        catRows + '</tbody></table></div></div></section>';
  }

  function controls() {
    function options(list, current, allLabel) {
      var html = '<option value="all">' + allLabel + '</option>';
      list.forEach(function (x) {
        html += '<option value="' + esc(x) + '"' + (x === current ? ' selected' : '') + '>' + esc(x) + '</option>';
      });
      return html;
    }
    function chip(tier, label) {
      return '<button type="button" class="chip" data-tier="' + tier + '" aria-pressed="' + (state.tier === tier) + '">' + label + '</button>';
    }
    return '<form class="controls" id="controls">' +
      '<label>Search<input type="search" id="f-q" placeholder="Protocol name..." value="' + esc(state.q) + '"></label>' +
      '<label>Category<select id="f-cat">' + options(categories, state.category, 'All categories') + '</select></label>' +
      '<label>Chain<select id="f-chain">' + options(chains, state.chain, 'All chains') + '</select></label>' +
      '<label>Sort by<select id="f-sort">' +
        '<option value="implied"' + (state.sort === 'implied' ? ' selected' : '') + '>Implied value</option>' +
        '<option value="tvl"' + (state.sort === 'tvl' ? ' selected' : '') + '>TVL</option>' +
        '<option value="momentum"' + (state.sort === 'momentum' ? ' selected' : '') + '>7d momentum</option>' +
        '<option value="age"' + (state.sort === 'age' ? ' selected' : '') + '>Age (oldest)</option>' +
        '<option value="capital"' + (state.sort === 'capital' ? ' selected' : '') + '>Farm capital (cheapest)</option>' +
      '</select></label>' +
      '<div class="tiers" role="group" aria-label="Tier filter">' +
        chip('all', 'All tiers') + chip('watchlist', 'Watchlist') + chip('early', 'Early') + chip('flagged', 'Flagged') +
      '</div></form>';
  }

  function filteredRows() {
    var rows = D.rows.filter(function (r) {
      if (state.tier !== 'all' && r.tier !== state.tier) return false;
      if (state.category !== 'all' && r.category !== state.category) return false;
      if (state.chain !== 'all' && r.chains.indexOf(state.chain) < 0) return false;
      if (state.q && r.name.toLowerCase().indexOf(state.q.toLowerCase()) < 0) return false;
      return true;
    });
    var key = {
      implied: function (r) { return -r.implied_value_usd; },
      tvl: function (r) { return -r.tvl_usd; },
      momentum: function (r) { return -(r.change_7d == null ? -999 : r.change_7d); },
      age: function (r) { return -(r.age_days == null ? -1 : r.age_days); },
      capital: function (r) { return r.farm_capital_usd * 1e12 - r.implied_value_usd; }
    }[state.sort];
    return rows.slice().sort(function (a, b) { return key(a) - key(b) || a.rank - b.rank; });
  }

  function boardTable(rows) {
    if (!rows.length) return '<div class="board"><div class="empty">No protocol matches those filters. Loosen one and the radar fills again.</div></div>';
    var shown = state.showAll ? rows : rows.slice(0, 50);
    var body = shown.map(function (r) {
      var barW = Math.max(2, Math.round(100 * Math.log10(r.implied_value_usd + 1) / Math.log10(maxImplied + 1)));
      return '<tr data-slug="' + esc(r.slug) + '"' + (r.rank <= 3 ? ' class="top3"' : '') + ' tabindex="0">' +
        '<td class="rank mono">' + r.rank + '</td>' +
        '<td><span class="pname">' + esc(r.name) + '</span>' + tierBadge(r.tier) +
          '<div class="pmeta">' + esc(r.category || 'Uncategorized') + ' &middot; ' + esc(r.chains.slice(0, 3).join(', ') || 'chain n/a') +
          (r.chains.length > 3 ? ' +' + (r.chains.length - 3) : '') + ' &middot; tracked ' + age(r.age_days) + '</div></td>' +
        '<td class="num mono">' + money(r.tvl_usd) + '<div class="band">TVL</div></td>' +
        '<td class="num mono">' + pct(r.change_7d) + '<div class="band">7 days</div></td>' +
        '<td class="num"><span class="implied mono">' + money(r.implied_value_usd) + '</span>' +
          '<div class="band mono">' + money(r.implied_low_usd) + ' – ' + money(r.implied_high_usd) + '</div>' +
          '<div class="bar"><i style="width:' + barW + '%"></i></div></td>' +
        '<td class="num mono">$' + r.farm_capital_usd + '<div class="band">to farm</div></td></tr>';
    }).join('');
    var more = rows.length > shown.length
      ? '<button type="button" class="showall" id="show-all">Show all ' + rows.length + ' protocols</button>' : '';
    return '<div class="board"><table class="board-t"><thead><tr>' +
      '<th>Rank</th><th>Protocol</th><th class="num">TVL</th><th class="num">Momentum</th>' +
      '<th class="num">Implied launch value (band)</th><th class="num">Farm capital</th></tr></thead>' +
      '<tbody>' + body + '</tbody></table>' + more + '</div>';
  }

  function footer() {
    return '<footer>Source: ' + esc(D.source) + '. "Records no token" is DefiLlama\'s record, not proof a token ' +
      'does not exist. Implied value is this radar\'s model claim about a hypothetical launch at today\'s record — ' +
      'not a prediction that a token will launch, and not financial advice. Farm plans assume points or snapshot ' +
      'eligibility that may never exist; never farm with money you cannot leave parked.</footer>';
  }

  function renderBoard() {
    var rows = filteredRows();
    var tierNote = state.tier === 'flagged'
      ? ' Flagged rows sit above the floor but off the watchlist — usually a parent protocol\'s product line, haircut to 35%.'
      : state.tier === 'early'
        ? ' Early rows are clean pre-token protocols below the ' + money(D.floor_usd) + ' watchlist floor — where a radar earns its name.'
        : '';
    app.innerHTML = '<div class="wrap">' + header() + controls() +
      '<p class="resultline">Showing <b>' + Math.min(rows.length, state.showAll ? rows.length : 50) + ' of ' + rows.length +
      '</b> protocols' + (state.category !== 'all' ? ' in ' + esc(state.category) : '') +
      (state.chain !== 'all' ? ' on ' + esc(state.chain) : '') + '.' + tierNote + '</p>' +
      boardTable(rows) + '<div style="height:16px"></div>' + methodology() + footer() + '</div>';
    app.setAttribute('aria-busy', 'false');
    bindControls();
  }

  function bindControls() {
    var q = document.getElementById('f-q');
    if (q) q.addEventListener('input', function () { state.q = q.value; state.showAll = false; refreshBoard(); });
    [['f-cat', 'category'], ['f-chain', 'chain'], ['f-sort', 'sort']].forEach(function (pair) {
      var el = document.getElementById(pair[0]);
      if (el) el.addEventListener('change', function () { state[pair[1]] = el.value; state.showAll = false; refreshBoard(); });
    });
    Array.prototype.forEach.call(document.querySelectorAll('.chip[data-tier]'), function (chipEl) {
      chipEl.addEventListener('click', function () { state.tier = chipEl.getAttribute('data-tier'); state.showAll = false; refreshBoard(); });
    });
    var showAll = document.getElementById('show-all');
    if (showAll) showAll.addEventListener('click', function () { state.showAll = true; refreshBoard(); });
    Array.prototype.forEach.call(document.querySelectorAll('tr[data-slug]'), function (tr) {
      function open() { location.hash = '#/p/' + tr.getAttribute('data-slug'); }
      tr.addEventListener('click', open);
      tr.addEventListener('keydown', function (e) { if (e.key === 'Enter') open(); });
    });
  }

  // Re-render only the result line + table so typing in search keeps focus.
  function refreshBoard() {
    var rows = filteredRows();
    var line = document.querySelector('.resultline');
    var board = document.querySelector('.board');
    if (!line || !board) { renderBoard(); return; }
    Array.prototype.forEach.call(document.querySelectorAll('.chip[data-tier]'), function (chipEl) {
      chipEl.setAttribute('aria-pressed', String(state.tier === chipEl.getAttribute('data-tier')));
    });
    line.innerHTML = 'Showing <b>' + Math.min(rows.length, state.showAll ? rows.length : 50) + ' of ' + rows.length + '</b> protocols.';
    var tmp = document.createElement('div');
    tmp.innerHTML = boardTable(rows);
    board.replaceWith(tmp.firstChild);
    bindControls();
  }

  function renderDetail(slug) {
    var r = null;
    D.rows.forEach(function (x) { if (x.slug === slug) r = x; });
    if (!r) { location.hash = '#/'; return; }
    var m = r.model;
    var peers = (D.peers[r.category] || []).map(function (p) {
      return '<tr><td>' + esc(p.name) + '</td><td class="mono">' + money(p.tvl_usd) + '</td>' +
        '<td class="mono">' + money(p.mcap_usd) + '</td><td class="mono">' + p.ratio.toFixed(2) + 'x</td></tr>';
    }).join('');
    var steps = r.farm_steps.map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('');
    var pool2 = r.implied_value_usd * 0.02, pool5 = r.implied_value_usd * 0.05;
    app.innerHTML = '<div class="wrap">' +
      '<a class="back" href="#/">&larr; Back to the board</a>' +
      '<div class="detail-head"><div>' +
        '<div class="eyebrow">Rank #' + r.rank + ' of ' + D.board_size + ' &middot; ' + esc(r.category || 'Uncategorized') + '</div>' +
        '<h1>' + esc(r.name) + tierBadge(r.tier) + '</h1>' +
        '<p class="sub">' + esc(r.chains.join(', ') || 'Chain not recorded') + ' &middot; tracked ' + age(r.age_days) +
        (r.listed_at ? ' (since ' + esc(r.listed_at) + ')' : '') + ' &middot; records no token in the snapshot.</p></div>' +
      '<div class="bigvalue"><div class="k" style="color:var(--faint);font-size:11px;letter-spacing:.14em;text-transform:uppercase;font-weight:700">Implied launch value</div>' +
        '<div class="v mono">' + money(r.implied_value_usd) + '</div>' +
        '<div class="d mono">band ' + money(r.implied_low_usd) + ' – ' + money(r.implied_high_usd) + ' (&divide;/x ' + r.band_factor.toFixed(1) + ')</div></div></div>' +
      (r.tier === 'flagged'
        ? '<div class="warn-note"><b>Flagged:</b> above the ' + money(D.floor_usd) + ' floor yet not on the watchlist — ' +
          'usually a parent protocol\'s product line, so any token would likely be the parent\'s. The model haircuts ' +
          'its standalone value to 35%; farm it as a bet on the parent, sized smaller.</div>' : '') +
      '<div class="facts">' +
        fact('TVL', money(r.tvl_usd)) + fact('7d momentum', pct(r.change_7d)) +
        fact('Farm capital', '$' + r.farm_capital_usd) + fact('Chains', String(r.chains.length)) +
        fact('Category comps', m.category_comps_n + ' traded') +
      '</div>' +
      '<div class="grid2">' +
        '<section class="card"><h2>Value decomposition</h2><div class="decomp mono">' +
          '<span class="k">Comps value from TVL (' + money(r.tvl_usd) + ')</span><span>' + money(m.comps_value_usd) + '</span>' +
          '<span class="k">Category adjustment (' + esc(r.category || 'none') + ', ' + m.category_comps_n + ' comps)</span><span>' + mult(Math.pow(10, m.category_adj_log10)) + '</span>' +
          '<span class="k">Momentum (7d ' + (r.change_7d == null ? 'n/a' : (r.change_7d > 0 ? '+' : '') + r.change_7d.toFixed(1) + '%') + ', damped)</span><span>' + mult(m.momentum_mult) + '</span>' +
          '<span class="k">Maturity (' + age(r.age_days) + ' tracked)</span><span>' + mult(m.maturity_mult) + '</span>' +
          '<span class="k">Chain breadth (' + r.chains.length + ' chains)</span><span>' + mult(m.breadth_mult) + '</span>' +
          (m.tier_mult < 1 ? '<span class="k">Flagged-tier haircut</span><span>' + mult(m.tier_mult) + '</span>' : '') +
          '<span class="k total">Implied launch value</span><span class="total">' + money(r.implied_value_usd) + '</span>' +
        '</div>' +
        '<h3>What a community allocation could mean</h3>' +
        '<p class="note">Pure arithmetic on the point estimate, not a promise: a 2% community allocation is a ' +
        '<b>' + money(pool2) + '</b> pool, 5% is <b>' + money(pool5) + '</b>, each split across every eligible farmer. ' +
        'Your share depends on how many wallets qualify and how the snapshot weights them — which is exactly why ' +
        'early, sustained, multi-chain activity is the plan below.</p>' +
        (peers ? '<h3>Traded peers in ' + esc(r.category || 'this category') + ' (the comps)</h3>' +
          '<table class="mini"><thead><tr><th>Protocol</th><th>TVL</th><th>Market cap</th><th>Mcap/TVL</th></tr></thead><tbody>' +
          peers + '</tbody></table>' : '<p class="note">No traded peers in this category; the global fit carries the estimate, hence the wide band.</p>') +
        '</section>' +
        '<section class="card"><h2>Farm plan — $' + r.farm_capital_usd + ' position</h2>' +
          '<ol class="farm">' + steps + '</ol>' +
          '<p class="note">Costs assume ' + esc(r.chains[0] || 'the main chain') + ' gas at normal levels. ' +
          'Eligibility rules are unknowable in advance; the plan maximizes the signals every known program has ' +
          'rewarded — early entry, sustained balance, repeated genuine use, more than one chain.</p></section>' +
      '</div>' + footer() + '</div>';
    app.setAttribute('aria-busy', 'false');
    window.scrollTo(0, 0);
  }
  function fact(k, v) {
    return '<div class="fact"><div class="k">' + k + '</div><div class="v mono">' + v + '</div></div>';
  }

  function route() {
    var parsed = parseHash();
    if (parsed.path.indexOf('/p/') === 0) {
      renderDetail(decodeURIComponent(parsed.path.slice(3)));
      return;
    }
    // Deep links for filtered views, e.g. #/?tier=early&cat=Dexs&chain=Base&sort=momentum
    var p = parsed.params;
    if (p.get('tier')) state.tier = p.get('tier');
    if (p.get('cat')) state.category = p.get('cat');
    if (p.get('chain')) state.chain = p.get('chain');
    if (p.get('sort')) state.sort = p.get('sort');
    if (p.get('q')) state.q = p.get('q');
    renderBoard();
  }

  window.addEventListener('hashchange', route);
  route();
})();
