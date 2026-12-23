/* global sch_initial, sch_recent, sch_dueDate, sch_iso, sch_toDate, sch_select,
          sch_shuffle, sch_next, sch_fold, sch_parseLadder */
(function () {
  'use strict';
  const day = date => sch_iso(sch_dueDate(date, 0)).slice(0, 10);
  const id = prefix => prefix + '_' + crypto.randomUUID().replaceAll('-', '');
  const now = () => new Date().toISOString();
  const text = (value, limit) => String(value || '').trim().slice(0, limit);
  const norm = value => text(value, 10000).normalize('NFKC').toLowerCase().replace(/[‘’]/g, "'").replace(/\s+/g, ' ');
  const cardExample = row => ({id: row.example_id, en: row.example_en, ko: row.translation_ko || ''});
  const insert = (table, values) => ({table, values});
  const edit = (table, id, values, version) => ({table, id, values, ...(version == null ? {} : {version})});
  const stateResult = state => ({
    row_version: Number(state.row_version), due_at: sch_iso(sch_toDate(state.due_at)),
    interval_days: Number(state.interval_days || 0)
  });
  const exampleRow = (expression_id, en, ko, timestamp) => ({
    example_id: id('ex'), expression_id, example_en: en, translation_ko: ko, example_type: 'AI',
    is_favorite: false, is_review_enabled: true, created_at: timestamp, updated_at: timestamp, row_version: 1
  });

  function item(row) {
    return {...row, id: row.e.expression_id, lifecycle: row.e.lifecycle_state || 'unseen',
      difficulty: Number(row.e.difficulty_level || 0), state: row.state || sch_initial()};
  }

  function recentRow(x) {
    const o = x.occ[0] || {};
    const created = sch_toDate(x.e.created_at);
    const imported = o.import_batch_id && sch_iso(sch_toDate(o.created_at)) === sch_iso(created);
    return {id: x.id, lifecycle: x.lifecycle, difficulty: x.difficulty, created: imported ? null : created,
      season: Number(o.season_no || 0), episode: Number(o.episode_no || 0), srcRow: Number(o.source_row || 0),
      source: o.resource_name || '', correct_streak: x.state.correct_streak || 0};
  }

  function chooseRecent(rows, options, date, count) {
    return sch_recent(rows.filter(x => !options.newOnly || x.lifecycle === 'unseen'), {
      count, days: Number(options.days || 0), sort: options.sort || 'recent',
      excludeKnown: options.excludeKnown !== false, source: options.source || 'all', now: date
    });
  }

  function card(x, groupSizes) {
    const e = x.e;
    const enabled = x.examples.filter(z => z.example_en && z.is_review_enabled).map(cardExample);
    const lg = e.link_group || '';
    return {id: x.id, text: e.expression_text, meaning: e.meaning_ko || '', usage: e.usage_note || '',
      note: e.personal_note || '', difficulty: x.difficulty, ev: Number(e.row_version),
      rv: Number(x.state.row_version), lc: x.lifecycle, isNew: x.lifecycle === 'unseen',
      example: enabled[0] || null, others: enabled.slice(1, 10),
      hidden: x.examples.filter(z => z.example_en && !z.is_review_enabled).slice(0, 10).map(cardExample),
      occurrences: x.occ.map(o => {
        const code = o.season_no && o.episode_no
          ? 'S' + String(o.season_no).padStart(2, '0') + 'E' + String(o.episode_no).padStart(2, '0')
          : o.episode_code_raw;
        return {source: [o.resource_name, code].filter(Boolean).join(' '), context: o.original_context || ''};
      }), lg, ln: groupSizes.get(lg) || 0};
  }

  window.createEnglishSupabaseBackend = function (client, sheetsCall) {
    const db = client.schema('en');
    const diffCache = new Map();
    function parse(result) {
      if (result.error) throw Object.assign(new Error(result.error.message), {code: result.error.code});
      return result.data;
    }
    const rpc = async (method, args) => parse(await db.rpc(method, args));
    const write = changes => changes.length && rpc('study_write', {p_changes: changes});
    const items = async (ids = null, details = false) =>
      (await rpc('study_items', {p_ids: ids, p_details: details})).map(item);
    async function all(query, order) {
      const rows = [];
      for (let offset = 0; ; offset += 500) {
        const page = parse(await query().order(order).range(offset, offset + 499));
        rows.push(...page);
        if (page.length < 500) return rows;
      }
    }
    const one = async query => parse(await query.maybeSingle());
    const settingRows = () => all(() => db.from('settings').select('*'), 'setting_key');
    const resources = () => all(() => db.from('resources').select('*'), 'resource_id');
    const settings = async () => Object.fromEntries((await settingRows()).map(r => [
      r.setting_key, ['integer', 'number'].includes(r.value_type) ? Number(r.setting_value)
        : r.value_type === 'boolean' ? String(r.setting_value).toUpperCase() === 'TRUE' : (r.setting_value || '')
    ]));
    const getHistory = filter => all(() => filter(db.from('review_history').select('*')), 'row_order');
    const historyFor = expression => getHistory(q => q.eq('expression_id', expression));
    const lookup = (table, key, value) => one(db.from(table).select('*').eq(key, value));

    async function cards(ids, summary, includeArchived = false) {
      if (!ids.length) return [];
      const detail = await items(ids, true);
      const groups = new Map();
      const relevant = new Set(detail.map(x => x.e.link_group).filter(Boolean));
      if (relevant.size) {
        const groupRows = summary || await all(() => db.from('expressions').select('link_group')
          .is('deleted_at', null).in('link_group', [...relevant]), 'row_order');
        for (const x of groupRows) {
          const g = x.e ? x.e.link_group : x.link_group;
          if (relevant.has(g)) groups.set(g, (groups.get(g) || 0) + 1);
        }
      }
      const byId = new Map(detail.filter(x => includeArchived || x.lifecycle !== 'archived').map(x => [x.id, card(x, groups)]));
      return ids.map(key => byId.get(key)).filter(Boolean);
    }

    async function open(mode, opts) {
      const date = new Date();
      const [summary, prefs] = await Promise.all([items(), mode === 'smart' ? settings() : {}]);
      const candidates = summary.map(recentRow);
      const target = opts.target || prefs.daily_target || 30;
      const ratioPct = opts.ratioPct ?? prefs.new_item_ratio_percent ?? 20;
      const recentPct = Math.max(0, Math.min(100, Number(opts.recentPct || 0)));
      let ids;
      if (mode === 'recent') ids = chooseRecent(candidates, opts, date, Math.min(1000, Number(opts.count) || 20)).map(x => x.id);
      else {
        const wanted = Math.round(target * recentPct / 100);
        const recent = wanted ? chooseRecent(candidates, {excludeKnown: true}, date, wanted).map(x => x.id) : [];
        const selected = new Set(recent);
        const others = summary.filter(x => !selected.has(x.id)).map(x => ({
          id: x.id, lifecycle: x.lifecycle, difficulty: x.difficulty, due_at: sch_toDate(x.state.due_at),
          review_count: x.state.review_count, correct_streak: x.state.correct_streak
        }));
        ids = sch_shuffle(recent.concat(sch_select(others, {target: target - recent.length, ratioPct, now: date}).map(x => x.id)));
      }
      const {session, resumed} = await rpc('open_study', {p_fresh: !!opts.fresh,
        p_session: {session_id: id('ses'), mode, queue: ids, selection_config: mode === 'recent' ? {recent: opts} : {target, ratioPct, recentPct}}});
      if (resumed) {
        const judged = new Set((await getHistory(q => q.eq('session_id', session.session_id).is('undone_at', null))).map(r => r.expression_id));
        ids = (session.queue || []).filter(key => !judged.has(key));
      }
      const result = await cards(ids, summary, true);
      return {session_id: session.session_id, cards: result, total: result.length, resumed, target, ratioPct};
    }

    async function submit(ev) {
      const duplicate = () => lookup('review_history', 'client_event_id', ev.client_event_id);
      if (await duplicate()) return {ok: true, dup: true};
      const [expression, state, prefs, past] = await Promise.all([
        lookup('expressions', 'expression_id', ev.expression_id), lookup('review_state', 'expression_id', ev.expression_id),
        settings(), historyFor(ev.expression_id)
      ]);
      if (!state || !expression) return {ok: false, error: 'no_state'};
      if (ev.expected_version !== undefined && Number(ev.expected_version) !== Number(state.row_version)) {
        return {ok: false, conflict: true, state: stateResult(state)};
      }
      const retry = past.some(row => row.session_id === ev.session_id && !row.undone_at);
      const date = new Date();
      const timestamp = date.toISOString();
      const review_id = id('rev');
      const algorithm = prefs.scheduler_algorithm || 'ladder_v1_test';
      const changes = [insert('review_history', {review_id, expression_id: ev.expression_id,
        example_id: ev.example_id || null, session_id: ev.session_id, reviewed_at: timestamp,
        judgment: ev.judgment, hint_used: !!ev.hint_used, answer_revealed: !!ev.answer_revealed,
        response_ms: ev.response_ms || null, client_event_id: ev.client_event_id, algorithm_version: algorithm})];
      let output = state;
      if (!retry) {
        const {lifecycle_state, ...scheduled} = sch_next(state, ev.judgment, !!ev.hint_used, sch_parseLadder(prefs.scheduler_intervals_days), date);
        output = {...scheduled, last_reviewed_at: timestamp, algorithm_version: algorithm, updated_at: timestamp, row_version: Number(state.row_version) + 1};
        changes.push(edit('review_state', ev.expression_id, output, state.row_version),
          edit('expressions', ev.expression_id, {lifecycle_state, updated_at: timestamp, row_version: Number(expression.row_version) + 1}, expression.row_version));
      } else {
        changes.push(edit('review_state', ev.expression_id, {row_version: state.row_version}, state.row_version));
      }
      try { await write(changes); }
      catch (error) {
        if (error.code === '23505' && await duplicate()) return {ok: true, dup: true};
        if (error.code !== '40001') throw error;
        const current = await lookup('review_state', 'expression_id', ev.expression_id);
        return {ok: false, conflict: true, state: stateResult(current || state)};
      }
      return {ok: true, review_id, retry, state: stateResult(output)};
    }

    async function undo(review_id) {
      const event = await lookup('review_history', 'review_id', review_id);
      if (!event) return {ok: false, error: 'not_found'};
      if (event.undone_at) return {ok: true, already: true};
      const expressionId = event.expression_id;
      const [expression, state, prefs, history] = await Promise.all([
        lookup('expressions', 'expression_id', expressionId), lookup('review_state', 'expression_id', expressionId),
        settings(), historyFor(expressionId)
      ]);
      if (!expression || !state) return {ok: false, error: 'no_state'};
      const timestamp = now();
      const {lifecycle_state, ...folded} = sch_fold(history.map(r => ({...r, reviewed_at: sch_toDate(r.reviewed_at) || new Date(0),
        undone: !!r.undone_at || r.review_id === review_id})), sch_parseLadder(prefs.scheduler_intervals_days));
      const next = {...folded, updated_at: timestamp, row_version: Number(state.row_version) + 1};
      await write([edit('review_history', review_id, {undone_at: timestamp}), edit('review_state', expressionId, next, state.row_version),
        edit('expressions', expressionId, {lifecycle_state, updated_at: timestamp, row_version: Number(expression.row_version) + 1}, expression.row_version)]);
      return {ok: true, state: stateResult(next)};
    }

    async function patchExpression(key, values, expected) {
      const old = await lookup('expressions', 'expression_id', key);
      if (!old) return {ok: false, error: 'not_found'};
      const conflict = {ok: false, conflict: true, version: Number(old.row_version),
        state: old.lifecycle_state, level: Number(old.difficulty_level)};
      if (expected != null && Number(expected) !== Number(old.row_version)) return conflict;
      const version = Number(old.row_version) + 1;
      try {
        await write([edit('expressions', key, {...values, updated_at: now(), row_version: version}, old.row_version)]);
      } catch (error) {
        if (error.code !== '40001') throw error;
        const current = await lookup('expressions', 'expression_id', key);
        return {...conflict, version: Number(current.row_version), state: current.lifecycle_state, level: Number(current.difficulty_level)};
      }
      return {ok: true, version, state: values.lifecycle_state, level: values.difficulty_level};
    }

    async function addExamples(key, pairs) {
      const current = await all(() => db.from('examples').select('example_en').eq('expression_id', key), 'row_order');
      const have = new Set(current.map(x => text(x.example_en, 300).toLowerCase()));
      const timestamp = now(), rows = [];
      let skipped = 0;
      for (const pair of (pairs || []).slice(0, 10)) {
        const en = text(pair.en, 300), ko = text(pair.ko, 300);
        if (!en || !ko) continue;
        if (have.has(en.toLowerCase())) { skipped++; continue; }
        have.add(en.toLowerCase());
        rows.push(exampleRow(key, en, ko, timestamp));
      }
      await write(rows.map(x => insert('examples', x)));
      return {ok: true, examples: rows.map(cardExample), skipped};
    }

    async function aiJson(prompt) {
      const response = await sheetsCall('ask', [prompt]);
      if (!response?.ok) return response || {ok: false, error: 'AI 응답 오류'};
      try {
        const cleaned = response.text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
        return {ok: true, value: JSON.parse(cleaned), model: response.model};
      } catch {
        return {ok: false, error: 'AI 응답을 읽지 못했어요'};
      }
    }

    async function generate(key, expression, meaning, avoid) {
      const count = avoid ? 1 : 3;
      const result = await aiJson('Write ' + count + ' short, natural English study examples for a Korean learner. ' +
        'Use this expression naturally: ' + text(expression, 200) + '. Korean meaning: ' + text(meaning, 200) +
        '. Return only a JSON array of objects {"en":"English example","ko":"natural Korean translation"}.' +
        (avoid ? ' Avoid these examples: ' + avoid.slice(0, 6).map(x => text(x, 200)).join(' | ') : ''));
      if (!result.ok) return result;
      const pairs = (Array.isArray(result.value) ? result.value : [result.value])
        .filter(x => x && text(x.en, 300) && text(x.ko, 300));
      return pairs.length ? {ok: true, pairs: pairs.slice(0, count), model: result.model}
        : {ok: false, error: '결과가 비어 있어요'};
    }

    async function capture(entries, meta, quick = false) {
      const [summary, allResources, prefs] = await Promise.all([items(), resources(), settings()]);
      const timestamp = now(), changes = [], ids = [];
      const title = text(meta.title || 'YouTube', 120);
      const source = quick ? '당근띠' : title + ' · ' + day(new Date(timestamp));
      let resource = allResources.find(r => r.resource_name === source);
      const known = new Map(summary.map(x => [norm(x.e.normalized_text || x.e.expression_text), x.id]));
      let skipped = 0;
      for (const entry of entries.slice(0, 400)) {
        if (!entry) { skipped++; continue; }
        const expression = text(entry.expression, 200), meaning = text(entry.meaning_ko, 200);
        const en = text(entry.example_en, 300), ko = text(entry.example_ko, 300), normalized = norm(expression);
        if (!expression || !meaning) { skipped++; continue; }
        if (known.has(normalized)) {
          if (quick) {
            const key = known.get(normalized), added = await addExamples(key, [{en, ko}]);
            return {ok: true, dup: true, id: key, text: expression, meaning,
              example: en && ko ? {en, ko} : null, exampleAdded: !!added.examples.length};
          }
          skipped++; continue;
        }
        if (!resource) {
          resource = {resource_id: quick ? 'res_me' : id('res'), resource_name: source,
            resource_type: quick ? 'self' : 'YouTube', canonical_url: text(meta.url, 300),
            note: quick ? '직접 추가' : '', created_at: timestamp, updated_at: timestamp, row_version: 1};
          changes.push(insert('resources', resource));
        }
        const expression_id = id('exp');
        known.set(normalized, expression_id);
        ids.push(expression_id);
        changes.push(insert('expressions', {expression_id, expression_text: expression, meaning_ko: meaning,
          normalized_text: normalized, usage_note: text(entry.note, 200), lifecycle_state: 'unseen',
          difficulty_level: 0, created_at: timestamp, updated_at: timestamp, row_version: 1}));
        const {lifecycle_state, ...initial} = sch_initial();
        changes.push(insert('review_state', {...initial, expression_id, updated_at: timestamp, row_version: 1,
          algorithm_version: prefs.scheduler_algorithm || 'ladder_v1_test'}));
        changes.push(insert('occurrences', {occurrence_id: id('occ'), expression_id, resource_id: resource.resource_id,
          ...(quick ? {} : {episode_title: title, original_context: en, source_url: text(meta.url, 300)}), created_at: timestamp}));
        if (en && ko) changes.push(insert('examples', exampleRow(expression_id, en, ko, timestamp)));
      }
      await write(changes);
      if (quick) {
        if (!ids.length) return {ok: false, error: '표현을 만들지 못했어요'};
        const entry = entries[0], en = text(entry.example_en, 300), ko = text(entry.example_ko, 300);
        return {ok: true, dup: false, id: ids[0], text: text(entry.expression, 200), meaning: text(entry.meaning_ko, 200),
          example: en && ko ? {en, ko} : null, exampleAdded: !!(en && ko)};
      }
      return {ok: true, added: ids.length, skipped, source};
    }

    async function linkChange(first, second, force) {
      const allItems = await items();
      const a = allItems.find(x => x.id === first), b = allItems.find(x => x.id === second);
      if (!a || (second != null && (!b || first === second))) return {ok: false, error: '단어를 찾지 못했어요'};
      const groupA = a.e.link_group, groupB = b?.e.link_group;
      const members = key => key ? allItems.filter(x => x.e.link_group === key) : [];
      const patch = (x, group) => edit('expressions', x.id, {link_group: group});
      if (!b) {
        const remaining = members(groupA).filter(x => x.id !== first);
        const changes = groupA ? [patch(a, null)] : [];
        if (remaining.length === 1) changes.push(patch(remaining.pop(), null));
        await write(changes);
        return {ok: true, removed: first, ids: remaining.map(x => x.id), n: remaining.length};
      }
      if (groupA && groupB && groupA !== groupB && !force) {
        return {ok: false, merge: true, sizeA: members(groupA).length, sizeB: members(groupB).length};
      }
      const group = groupA || groupB || id('lg');
      const joined = [...new Map([...members(groupA), ...members(groupB), a, b].map(x => [x.id, x])).values()];
      await write(joined.filter(x => x.e.link_group !== group).map(x => patch(x, group)));
      return {ok: true, group, ids: joined.map(x => x.id), n: joined.length};
    }

    async function stats() {
      const date = new Date(), today = day(date);
      const start = sch_dueDate(date, -400).toISOString(), end = sch_dueDate(date, 1);
      const [summary, examples, history, sessions] = await Promise.all([
        items(), all(() => db.from('examples').select('expression_id,example_en').eq('is_review_enabled', true), 'row_order'),
        getHistory(q => q.gte('reviewed_at', start).is('undone_at', null)),
        all(() => db.from('sessions').select('started_at').eq('mode', 'smart').gte('started_at', start), 'row_order')
      ]);
      const counted = summary.filter(x => x.lifecycle !== 'archived');
      const withExamples = new Set(examples.filter(x => x.example_en).map(x => x.expression_id));
      const withEx = counted.filter(x => withExamples.has(x.id)).length;
      const cal = {}, open = {};
      let weekN = 0, weekOk = 0;
      for (const r of history) {
        const t = sch_toDate(r.reviewed_at);
        if (!t) continue;
        const key = day(t);
        cal[key] = (cal[key] || 0) + 1;
        if (date - t <= 7 * 86400000) { weekN++; if (r.judgment === 'correct') weekOk++; }
      }
      for (const r of sessions) if (r.started_at) open[day(new Date(r.started_at))] = 1;
      const daily = Array.from({length: 28}, (_, i) => {
        const d = day(sch_dueDate(date, i - 27));
        return {d, n: cal[d] || 0};
      });
      const missed = counted.filter(x => Number(x.state.wrong_count) > 0)
        .map(x => ({id: x.id, text: x.e.expression_text, meaning: x.e.meaning_ko || '',
          wrong: Number(x.state.wrong_count), reviews: Number(x.state.review_count)}))
        .sort((a, b) => b.wrong - a.wrong || b.reviews - a.reviews).slice(0, 10);
      return {ok: true, total: counted.length, reviewed: counted.filter(x => x.state.review_count > 0).length,
        longTerm: counted.filter(x => x.lifecycle === 'long_term').length, withEx, noEx: counted.length - withEx,
        dueToday: counted.filter(x => x.lifecycle !== 'on_hold' && x.state.review_count > 0
          && x.state.due_at && new Date(x.state.due_at) < end).length,
        daily, cal, open, today, weekN, weekOk, missed};
    }

    const routes = {
      async settings() {
        const [prefs, allResources] = await Promise.all([settings(), resources()]);
        return {...prefs, _sources: allResources.map(r => r.resource_name).filter(Boolean)};
      },
      async recentCounts(options = {}) {
        const date = new Date(), rows = (await items()).map(recentRow);
        const todayDays = Math.max((date - sch_dueDate(date, 0)) / 86400000, 0.0001);
        return {ok: true,
          today: chooseRecent(rows, {days: todayDays, excludeKnown: false}, date, rows.length).length,
          unseen: chooseRecent(rows, {source: options.source, excludeKnown: false, newOnly: true}, date, rows.length).length,
          selected: chooseRecent(rows, {...options, days: options.days || 7}, date, rows.length).length};
      },
      async cards(ids) { return {ok: true, cards: await cards((ids || []).slice(0, 1000))}; },
      start: (options = {}) => open('smart', options),
      recent: (options = {}) => open('recent', options),
      submit,
      undo,
      stats,
      async endSession(key, status = 'completed') {
        const timestamp = now();
        const current = await lookup('sessions', 'session_id', key);
        if (current && current.status !== 'abandoned') {
          await write([edit('sessions', key, {status, ended_at: timestamp, updated_at: timestamp})]);
        }
        return {ok: true};
      },
      setNote: (key, note, version) => patchExpression(key, {personal_note: String(note || '').slice(0, 4000)}, version),
      setDifficulty: (key, value, version) => patchExpression(key, {difficulty_level: Math.max(0, Math.min(3, Number(value)))}, version),
      removeExpression: key => patchExpression(key, {deleted_at: now()}),
      // 보류한(숨긴) 카드를 고친 표현으로 바꿔 등록: 새 카드는 새 단어로 처음부터, 출처·원본 대사만 따라감
      async replaceExpression(key, entry = {}) {
        const expression = text(entry.expression, 200), meaning = text(entry.meaning_ko, 200), normalized = norm(expression);
        if (!expression || !meaning) return {ok: false, error: '표현과 뜻을 모두 넣어 주세요'};
        const [old, summary, prefs, occ] = await Promise.all([
          lookup('expressions', 'expression_id', key), items(), settings(),
          all(() => db.from('occurrences').select('*').eq('expression_id', key), 'row_order')]);
        if (!old) return {ok: false, error: 'not_found'};
        if (old.replaced_by) return {ok: false, error: '이미 바꿔 등록했어요'};
        const dup = summary.find(x => x.id !== key && norm(x.e.normalized_text || x.e.expression_text) === normalized);
        if (dup) return {ok: false, dup: true, id: dup.id, error: '이미 있는 표현이에요: ' + dup.e.expression_text};
        const timestamp = now(), expression_id = id('exp'), changes = [];
        changes.push(insert('expressions', {expression_id, expression_text: expression, meaning_ko: meaning,
          normalized_text: normalized, lifecycle_state: 'unseen', difficulty_level: 0,
          created_at: timestamp, updated_at: timestamp, row_version: 1}));
        const {lifecycle_state, ...initial} = sch_initial();
        changes.push(insert('review_state', {...initial, expression_id, updated_at: timestamp, row_version: 1,
          algorithm_version: prefs.scheduler_algorithm || 'ladder_v1_test'}));
        for (const o of occ) {
          const {user_id, row_order, occurrence_id, expression_id: _old, ...rest} = o;
          const values = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== null));
          changes.push(insert('occurrences', {...values, occurrence_id: id('occ'), expression_id}));
        }
        changes.push(edit('expressions', key, {replaced_by: expression_id, deleted_at: old.deleted_at || timestamp,
          updated_at: timestamp, row_version: Number(old.row_version) + 1}, old.row_version));
        await write(changes);
        return {ok: true, id: expression_id, text: expression, meaning, occurrences: occ.length};
      },
      async restoreExpression(key) {
        const row = await lookup('expressions', 'expression_id', key);
        if (!row) return {ok: false, error: 'not_found'};
        if (row.deleted_at) await write([edit('expressions', key, {deleted_at: null, updated_at: now(),
          row_version: Math.max(1, Number(row.row_version) - 1)}, row.row_version)]);
        return {ok: true};
      },
      addExamples,
      async deleteExample(key, exampleId) {
        const row = await lookup('examples', 'example_id', exampleId);
        if (!row || row.expression_id !== key) return {ok: false, error: 'not_found'};
        await write([edit('examples', exampleId, {is_review_enabled: false, updated_at: now()})]);
        return {ok: true};
      },
      async restoreExample(exampleId) {
        const row = await lookup('examples', 'example_id', exampleId);
        if (!row) return {ok: false, error: 'not_found'};
        await write([edit('examples', exampleId, {is_review_enabled: true, updated_at: now()})]);
        return {ok: true};
      },
      async deletedExamples() {
        const [rows, expressions] = await Promise.all([
          all(() => db.from('examples').select('*').eq('is_review_enabled', false), 'row_order'),
          all(() => db.from('expressions').select('expression_id,expression_text'), 'row_order')
        ]);
        const names = new Map(expressions.map(x => [x.expression_id, x.expression_text]));
        const hidden = rows.filter(x => x.example_en).sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
        return {ok: true, total: hidden.length, items: hidden.slice(0, 40).map(x => ({...cardExample(x),
          expressionId: x.expression_id, text: names.get(x.expression_id) || '', at: x.updated_at || ''}))};
      },
      async genExamples(key, expression, meaning) {
        const result = await generate(key, expression, meaning);
        return result.ok ? {...await addExamples(key, result.pairs), model: result.model} : result;
      },
      async replaceExample(key, exampleId, expression, meaning, avoid = []) {
        const result = await generate(key, expression, meaning, avoid);
        if (!result.ok) return result;
        const pair = result.pairs[0];
        if (!exampleId) {
          const added = await addExamples(key, [pair]);
          return added.examples.length ? {ok: true, example: added.examples[0], replaced: false}
            : {ok: false, error: '저장하지 못했어요'};
        }
        const row = await lookup('examples', 'example_id', exampleId);
        if (!row || row.expression_id !== key) return {ok: false, error: 'not_found'};
        const en = text(pair.en, 300), ko = text(pair.ko, 300);
        await write([edit('examples', exampleId, {example_en: en, translation_ko: ko, is_review_enabled: true, updated_at: now()})]);
        return {ok: true, example: {id: exampleId, en, ko}, replaced: true, model: result.model};
      },
      async genMissing(limit = 5) {
        const [summary, existing] = await Promise.all([items(), all(() => db.from('examples').select('expression_id,example_en'), 'row_order')]);
        const have = new Set(existing.filter(x => x.example_en).map(x => x.expression_id));
        const missing = summary.filter(x => x.lifecycle !== 'archived' && !have.has(x.id));
        let done = 0;
        for (const x of missing.slice(0, Math.min(8, Number(limit) || 5))) {
          const result = await routes.genExamples(x.id, x.e.expression_text, x.e.meaning_ko);
          if (!result.ok) return {...result, done, remaining: missing.length - done};
          done++;
        }
        return {ok: true, done, remaining: missing.length - done};
      },
      async quickAdd(input) {
        const value = text(input, 300);
        if (!value) return {ok: false, error: '내용이 비어 있어요'};
        const ai = await aiJson('Extract the most useful English vocabulary expression from this Korean or English learner input. ' +
          'Return only JSON with expression, meaning_ko, example_en, example_ko and optional note. Input: ' + JSON.stringify(value));
        if (!ai.ok) return ai;
        return {...await capture([Array.isArray(ai.value) ? ai.value[0] : ai.value], {}, true), model: ai.model};
      },
      // 한 영상에서 담은 단어들(영상 주소 youtu.be/<id> 가 들어간 출처에 연결된 단어, 숨긴 것 제외)
      async vidSaved(videoId) {
        const vid = text(videoId, 20);
        if (!/^[\w-]{11}$/.test(vid)) return {ok: false, error: '영상 주소가 올바르지 않아요'};
        const res = (await resources()).filter(r => String(r.canonical_url || '').includes('youtu.be/' + vid) || String(r.canonical_url || '').includes('v=' + vid));
        if (!res.length) return {ok: true, cards: []};
        const occ = await all(() => db.from('occurrences').select('expression_id,resource_id').in('resource_id', res.map(r => r.resource_id)), 'row_order');
        const ids = [...new Set(occ.map(o => o.expression_id))];
        if (!ids.length) return {ok: true, cards: []};
        const alive = new Set((await all(() => db.from('expressions').select('expression_id').in('expression_id', ids).is('deleted_at', null), 'expression_id')).map(x => x.expression_id));
        return {ok: true, cards: await cards(ids.filter(x => alive.has(x)))};
      },
      ytSave: (selected, meta = {}) => capture(selected || [], meta),
      async linkSearch(query) {
        const q = norm(query);
        if (!q) return [];
        return (await items()).map(x => {
          const label = x.e.expression_text, t = norm(label), m = norm(x.e.meaning_ko);
          return {id: x.id, text: label, meaning: x.e.meaning_ko || '', lg: x.e.link_group || '',
            rank: t === q ? 0 : t.startsWith(q) ? 1 : t.includes(q) ? 2 : m.includes(q) ? 3 : -1};
        }).filter(x => x.rank >= 0).sort((a, b) => a.rank - b.rank || a.text.length - b.text.length).slice(0, 15);
      },
      async linkGet(key) {
        const source = await lookup('expressions', 'expression_id', key);
        if (!source?.link_group || source.deleted_at) return {ok: true, group: '', cards: []};
        const peers = await all(() => db.from('expressions').select('expression_id').is('deleted_at', null).eq('link_group', source.link_group), 'row_order');
        return {ok: true, group: source.link_group, cards: await cards(peers.map(x => x.expression_id).filter(x => x !== key), null, true)};
      },
      linkAdd: linkChange,
      linkRemove: key => linkChange(key, null, false),
      async linkDiff(key, mode) {
        const [original, linked] = await Promise.all([lookup('expressions', 'expression_id', key), routes.linkGet(key)]);
        if (!original || !linked.cards.length) return {ok: true, text: ''};
        const members = [{id: key, text: original.expression_text, meaning: original.meaning_ko}, ...linked.cards]
          .sort((a, b) => a.id.localeCompare(b.id));
        const signature = JSON.stringify(members.map(x => [x.id, x.text, x.meaning]));
        const cached = diffCache.get(linked.group);
        if (mode !== 'remake' && cached?.signature === signature) return {ok: true, text: cached.text, cached: true};
        if (mode === 'peek') return {ok: true, text: ''};
        const output = await sheetsCall('ask', ['연결된 영어 표현들의 뜻, 뉘앙스, 쓰임 차이를 한국어로 간단히 설명하고 짧은 영어 예문을 들어 주세요.\n' +
          members.map(x => '- ' + x.text + ': ' + (x.meaning || '')).join('\n')]);
        if (output?.ok) diffCache.set(linked.group, {signature, text: output.text});
        return output;
      },
      async prof() {
        const start = performance.now();
        const data = await items();
        const ms = Math.round(performance.now() - start);
        return {ok: true, open: 0, total: ms, tables: {study_items: {ms, rows: data.length}}};
      },
      warm: () => ({ok: true}),
      purgeDeleted: () => ({ok: true, purged: 0, purgedExpr: 0})
    };

    return function (name, args) {
      if (['ask', 'ytChunks', 'ytExtract', 'ytTest', 'tts', 'vidSearch', 'vidTranscript', 'vidQuota', 'vidTrend'].includes(name)) return sheetsCall(name, args);
      if (!Object.hasOwn(routes, name)) throw new Error('지원하지 않는 영어 보카 요청');
      return routes[name](...args);
    };
  };
})();
