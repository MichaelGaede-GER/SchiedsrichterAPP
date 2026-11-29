// =====================================================================
//  DATENSCHICHT (Store)  +  gemeinsame Helfer (Flaggen, Import-Parsing)
//  Zwei Backends:
//   - 'supabase' : echte Datenbank + Realtime (geräteübergreifend, Internet)
//   - 'local'    : Fallback über localStorage + BroadcastChannel
//                  (nur Tabs im selben Browser – gut zum Ausprobieren)
// =====================================================================

const Store = (() => {
  const cfg = window.CONFIG || {};
  const useSupabase = !!(cfg.SUPABASE_URL && cfg.SUPABASE_ANON_KEY);
  let sb = null;

  // Zeitlimit für jede Supabase-Anfrage: Bei WLAN ohne Internet hängen Anfragen sonst
  // sehr lange -> Tablet zeigt zu lange „Online“, Anmeldung/Laden bleibt stehen.
  // Abgebrochene Anfragen werden wie ein Netzfehler behandelt (court.html sendet später nach).
  function fetchWithTimeout(input, init) {
    init = init || {};
    if (typeof AbortController === 'undefined') return fetch(input, init);
    const ms = Number(cfg.FETCH_TIMEOUT_MS) || 15000;
    const ac = new AbortController(), outer = init.signal;
    if (outer) { if (outer.aborted) ac.abort(); else outer.addEventListener('abort', () => ac.abort(), { once: true }); }
    const t = setTimeout(() => ac.abort(), ms);
    return fetch(input, Object.assign({}, init, { signal: ac.signal })).finally(() => clearTimeout(t));
  }

  function initSupabase() {
    // Robust: Falls supabase-js nicht lädt (z. B. älterer Chromium in OBS), bleibt
    // Store trotzdem verfügbar; öffentliche Anzeigen holen ihre Daten dann per fetch.
    try { sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY, { global: { fetch: fetchWithTimeout } }); }
    catch (e) { sb = null; console.warn('[store] supabase-js nicht verfügbar:', e && (e.message || e)); }
  }

  // Realtime-Abo, gefiltert auf ein Turnier.
  // INSERT/UPDATE werden serverseitig auf tournament_id gefiltert; DELETE-Ereignisse lassen sich
  // bei Supabase nicht filtern und werden daher ungefiltert (selten) mitgehört.
  let RT_SEQ = 0;
  function rtSub(prefix, tables, callback) {
    const tid = tables[0][1];
    const ch = sb.channel(prefix + '-' + (tid || 'none') + '-' + (++RT_SEQ));
    tables.forEach(([table, t]) => {
      if (t) {
        const f = 'tournament_id=eq.' + t;
        ch.on('postgres_changes', { event: 'INSERT', schema: 'public', table, filter: f }, () => callback());
        ch.on('postgres_changes', { event: 'UPDATE', schema: 'public', table, filter: f }, () => callback());
        ch.on('postgres_changes', { event: 'DELETE', schema: 'public', table }, () => callback());
      } else {
        ch.on('postgres_changes', { event: '*', schema: 'public', table }, () => callback());
      }
    });
    ch.subscribe();
    return () => sb.removeChannel(ch);
  }

  // ---------------- SUPABASE-BACKEND ----------------
  const SupabaseStore = {
    mode: 'supabase',
    async listMatches(tid) {
      // nur das eigene Turnier laden (tid === undefined -> alle, null -> Altdaten ohne Turnier)
      let q = sb.from('matches').select('*');
      if (tid) q = q.eq('tournament_id', tid); else if (tid === null) q = q.is('tournament_id', null);
      const { data, error } = await q;
      if (error) throw error;
      return (data || []).slice().sort((a, b) => (a.sort_ts || 0) - (b.sort_ts || 0));
    },    async getMatch(id) {
      const { data, error } = await sb.from('matches').select('*').eq('id', id).single();
      if (error) throw error; return data;
    },
    async updateMatch(id, patch) {
      const { error } = await sb.from('matches')
        .update({ ...patch, updated_at: new Date().toISOString() }).eq('id', id);
      if (error) throw error;
    },
    async setAllBestOf(bestOf, tid) {
      let q = sb.from('matches').update({ best_of: bestOf, updated_at: new Date().toISOString() }).eq('status', 'scheduled');
      q = tid ? q.eq('tournament_id', tid) : q.is('tournament_id', null);
      const { error } = await q; if (error) throw error;
    },
    async insertMatch(match) {
      const { data, error } = await sb.from('matches').insert(match).select().single();
      if (error) throw error; return data;
    },
    async insertMany(rows) {
      if (!rows.length) return [];
      const { data, error } = await sb.from('matches').insert(rows).select();
      if (error) throw error; return data;
    },
    async deleteAll() {
      await sb.from('matches').delete().neq('id', '00000000-0000-0000-0000-000000000000');
    },
    subscribeAll(callback, tid) { return rtSub('matches', [['matches', tid]], callback); },

    // ---- Begegnungen (Teamturnier) ----
    async listTies(tid) {
      let q = sb.from('ties').select('*');
      if (tid) q = q.eq('tournament_id', tid); else if (tid === null) q = q.is('tournament_id', null);
      const { data, error } = await q;
      if (error) throw error;
      return (data || []).slice().sort((a, b) => (a.sort_ts || 0) - (b.sort_ts || 0));
    },
    async getTie(id) {
      const { data, error } = await sb.from('ties').select('*').eq('id', id).single();
      if (error) throw error; return data;
    },
    async insertTie(tie) {
      const { data, error } = await sb.from('ties').insert(tie).select().single();
      if (error) throw error; return data;
    },
    async updateTie(id, patch) {
      const { error } = await sb.from('ties')
        .update({ ...patch, updated_at: new Date().toISOString() }).eq('id', id);
      if (error) throw error;
    },
    async deleteTie(id) {
      // zugehörige Einzel mitlöschen, dann die Begegnung
      await sb.from('matches').delete().eq('tie_id', id);
      const { error } = await sb.from('ties').delete().eq('id', id);
      if (error) throw error;
    },
    async matchesByTie(tieId) {
      const { data, error } = await sb.from('matches').select('*').eq('tie_id', tieId);
      if (error) throw error;
      return (data || []).slice().sort((a, b) => (a.tie_pos || 0) - (b.tie_pos || 0));
    },
    subscribeTies(callback, tid) { return rtSub('ties', [['ties', tid], ['matches', tid]], callback); },

    async getSettingsRaw() {
      const { data, error } = await sb.from('app_settings').select('data').eq('id', 'app').maybeSingle();
      if (error) throw error; return (data && data.data) || {};
    },
    async saveSettingsRaw(obj) {
      const { error } = await sb.from('app_settings')
        .upsert({ id: 'app', data: obj, updated_at: new Date().toISOString() });
      if (error) throw error;
    },
    async getTournamentSettings(tid) {
      const { data, error } = await sb.from('tournaments').select('settings').eq('id', tid).maybeSingle();
      if (error) throw error; return (data && data.settings) || {};
    },
    async saveTournamentSettings(tid, obj) {
      const { error } = await sb.from('tournaments').update({ settings: obj }).eq('id', tid);
      if (error) throw error;
    },
    subscribeSettings(callback, tid) {
      const name = 'settings-' + (tid || 'none') + '-' + (++RT_SEQ);
      const ch = sb.channel(name)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'app_settings' }, () => callback());
      // nur Änderungen am eigenen Turnier (andere Turniere lösen kein Neuladen aus)
      ch.on('postgres_changes', tid ? { event: '*', schema: 'public', table: 'tournaments', filter: 'id=eq.' + tid }
                                    : { event: '*', schema: 'public', table: 'tournaments' }, () => callback());
      ch.subscribe();
      return () => sb.removeChannel(ch);
    },
    async listTournaments() {
      const { data, error } = await sb.from('tournaments').select('*').order('created_at', { ascending: true });
      if (error) throw error; return data || [];
    },
    async createTournament(name) {
      let uid=null;
      try{ const { data:{ user } } = await sb.auth.getUser(); uid = user && user.id; }catch(e){}
      if(!uid){ const e=new Error('Für das Erstellen eines Turniers ist eine Anmeldung erforderlich.'); e.friendly=true; throw e; }
      // owner-Spalte (created_by) wird serverseitig per DEFAULT auth.uid() gesetzt (siehe tournaments-rls.sql)
      const { data, error } = await sb.from('tournaments').insert({ name }).select().single();
      if (error){
        if(/row-level security|violates|permission|not authorized/i.test(error.message||'')){
          const e=new Error('Keine Berechtigung zum Erstellen von Turnieren. Bitte melde dich an oder lass dir die Rechte freigeben (RLS-Migration ausführen).'); e.friendly=true; throw e;
        }
        throw error;
      }
      return data;
    },
    async renameTournament(id, name) {
      const { error } = await sb.from('tournaments').update({ name }).eq('id', id);
      if (error) throw error;
    },
    async deleteTournament(id) {
      await sb.from('matches').delete().eq('tournament_id', id);
      const { error } = await sb.from('tournaments').delete().eq('id', id);
      if (error) throw error;
    },
    async deleteMatchesOfTournament(id) {
      if (id) await sb.from('matches').delete().eq('tournament_id', id);
      else await sb.from('matches').delete().is('tournament_id', null);
    },
    async deleteMatch(id) { const { error } = await sb.from('matches').delete().eq('id', id); if (error) throw error; },
    async adoptOrphans(toId) {
      const { error } = await sb.from('matches').update({ tournament_id: toId }).is('tournament_id', null);
      if (error) throw error;
    },
    // ---- Anlagen (Katalog) ----
    async listVenues() {
      const { data, error } = await sb.from('venues').select('id,name,city,venue_courts(court_no)').order('name');
      if (error) throw error;
      return (data || []).map(v => ({ id: v.id, name: v.name, city: v.city, courtCount: (v.venue_courts || []).length }));
    },
    async getVenueCourts(venueId) {
      const { data, error } = await sb.from('venue_courts').select('court_no,name').eq('venue_id', venueId).order('court_no');
      if (error) throw error; return data || [];
    },
    async createVenue(name, city, courtCount) {
      const { data, error } = await sb.from('venues').insert({ name, city: city || null }).select('id').single();
      if (error) throw error;
      const id = data.id, n = Math.max(0, parseInt(courtCount, 10) || 0), rows = [];
      for (let i = 1; i <= n; i++) rows.push({ venue_id: id, court_no: i });
      if (rows.length) { const r = await sb.from('venue_courts').insert(rows); if (r.error) throw r.error; }
      return { id, name, city: city || null, courtCount: n };
    },
    async setVenueCourtCount(venueId, courtCount) {
      const n = Math.max(0, parseInt(courtCount, 10) || 0);
      await sb.from('venue_courts').delete().eq('venue_id', venueId).gt('court_no', n);
      const rows = []; for (let i = 1; i <= n; i++) rows.push({ venue_id: venueId, court_no: i });
      if (rows.length) { const r = await sb.from('venue_courts').upsert(rows); if (r.error) throw r.error; }
    },
    async deleteVenue(venueId) {
      const { error } = await sb.from('venues').delete().eq('id', venueId); if (error) throw error;
    },
    // Court-Namen einer Anlage setzen: list = [{court_no, name}] – leerer Name = Standard („Court X“)
    async setVenueCourtNames(venueId, list) {
      const res = await Promise.all((list || []).map(c => sb.from('venue_courts')
        .update({ name: (c.name != null && String(c.name).trim()) || null })
        .eq('venue_id', venueId).eq('court_no', c.court_no)));
      const bad = res.find(r => r && r.error); if (bad) throw bad.error;
    },
    // ---- Turnier <-> Location ----
    async getTournamentVenues(tid) {
      const { data, error } = await sb.from('tournament_venues')
        .select('venue_id,sort,venues(name,city)').eq('tournament_id', tid).order('sort');
      if (error) throw error;
      return (data || []).map(r => ({ venue_id: r.venue_id, sort: r.sort,
        name: r.venues ? r.venues.name : '', city: r.venues ? r.venues.city : '' }));
    },
    async setTournamentVenues(tid, venueIds) {
      await sb.from('tournament_venues').delete().eq('tournament_id', tid);
      const rows = (venueIds || []).map((id, i) => ({ tournament_id: tid, venue_id: id, sort: i }));
      if (rows.length) { const r = await sb.from('tournament_venues').insert(rows); if (r.error) throw r.error; }
    },
    // ---- Turnier-Courts (welche Courts + Funktion) ----
    async getTournamentCourts(tid) {
      const { data, error } = await sb.from('tournament_courts')
        .select('venue_id,court_no,function,sort').eq('tournament_id', tid).order('sort');
      if (error) throw error; return data || [];
    },
    async setTournamentCourts(tid, venueId, courts) {
      await sb.from('tournament_courts').delete().eq('tournament_id', tid).eq('venue_id', venueId);
      const rows = (courts || []).map((c, i) => ({ tournament_id: tid, venue_id: venueId,
        court_no: c.court_no, function: c.function || 'normal', sort: c.sort != null ? c.sort : i }));
      if (rows.length) { const r = await sb.from('tournament_courts').insert(rows); if (r.error) throw r.error; }
    },
    subscribeTournaments(callback) {
      const ch = sb.channel('tours-all')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'tournaments' },
            () => callback()).subscribe();
      return () => sb.removeChannel(ch);
    },
  };

  // ---------------- LOKALES BACKEND ----------------
  const KEY = 'squash_matches';
  const bc = ('BroadcastChannel' in window) ? new BroadcastChannel('squash') : null;
  function readLS() { try { return JSON.parse(localStorage.getItem(KEY) || '[]'); } catch { return []; } }
  function writeLS(rows) { localStorage.setItem(KEY, JSON.stringify(rows)); if (bc) bc.postMessage({ t: 'changed' }); }
  function uuid() {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
      const r = Math.random() * 16 | 0, v = c === 'x' ? r : (r & 0x3 | 0x8); return v.toString(16); });
  }
  const LocalStore = {
    mode: 'local',
    async listMatches() {
      const rows = readLS();
      rows.sort((a, b) => (a.sort_ts || 0) - (b.sort_ts || 0));
      return rows;
    },
    async getMatch(id) { return readLS().find(m => m.id === id) || null; },
    async updateMatch(id, patch) {
      const rows = readLS(); const i = rows.findIndex(m => m.id === id);
      if (i >= 0) { rows[i] = { ...rows[i], ...patch }; writeLS(rows); }
    },
    async setAllBestOf(bestOf, tid) {
      const rows = readLS(); let n = 0;
      rows.forEach(m => { const sameT = tid ? m.tournament_id === tid : !m.tournament_id;
        if (m.status === 'scheduled' && sameT) { m.best_of = bestOf; n++; } });
      if (n) writeLS(rows);
    },
    async insertMatch(match) {
      const rows = readLS(); const row = { id: uuid(), created_at: new Date().toISOString(), ...match };
      rows.push(row); writeLS(rows); return row;
    },
    async insertMany(list) {
      const rows = readLS();
      const added = list.map(m => ({ id: uuid(), created_at: new Date().toISOString(), ...m }));
      rows.push(...added); writeLS(rows); return added;
    },
    async deleteAll() { writeLS([]); },
    subscribeAll(callback) {
      const onMsg = e => { if (!e.data || e.data.t === 'changed') callback(); };
      const onStorage = e => { if (e.key === KEY) callback(); };
      if (bc) bc.addEventListener('message', onMsg);
      window.addEventListener('storage', onStorage);
      return () => { if (bc) bc.removeEventListener('message', onMsg); window.removeEventListener('storage', onStorage); };
    },

    // ---- Begegnungen (Teamturnier) ----
    async listTies() { try { return JSON.parse(localStorage.getItem('squash_ties') || '[]'); }
      catch { return []; } },
    async getTie(id) { return (await this.listTies()).find(t => t.id === id) || null; },
    async insertTie(tie) {
      const rows = await this.listTies();
      const row = { id: uuid(), created_at: new Date().toISOString(), ...tie };
      rows.push(row); localStorage.setItem('squash_ties', JSON.stringify(rows));
      if (bc) bc.postMessage({ t: 'ties' }); return row;
    },
    async updateTie(id, patch) {
      const rows = await this.listTies(); const i = rows.findIndex(t => t.id === id);
      if (i >= 0) { rows[i] = { ...rows[i], ...patch }; localStorage.setItem('squash_ties', JSON.stringify(rows));
        if (bc) bc.postMessage({ t: 'ties' }); }
    },
    async deleteTie(id) {
      const rows = (await this.listTies()).filter(t => t.id !== id);
      localStorage.setItem('squash_ties', JSON.stringify(rows));
      const ms = readLS().filter(m => m.tie_id !== id); writeLS(ms);
      if (bc) bc.postMessage({ t: 'ties' });
    },
    async matchesByTie(tieId) {
      return readLS().filter(m => m.tie_id === tieId)
        .sort((a, b) => (a.tie_pos || 0) - (b.tie_pos || 0));
    },
    subscribeTies(callback) {
      const onMsg = e => { if (e.data && (e.data.t === 'ties' || e.data.t === 'changed')) callback(); };
      const onStorage = e => { if (e.key === 'squash_ties' || e.key === KEY) callback(); };
      if (bc) bc.addEventListener('message', onMsg);
      window.addEventListener('storage', onStorage);
      return () => { if (bc) bc.removeEventListener('message', onMsg); window.removeEventListener('storage', onStorage); };
    },

    async getSettingsRaw() { try { return JSON.parse(localStorage.getItem('squash_settings') || '{}'); } catch { return {}; } },
    async saveSettingsRaw(obj) {
      localStorage.setItem('squash_settings', JSON.stringify(obj));
      if (bc) bc.postMessage({ t: 'settings' });
    },
    async getTournamentSettings(tid) {
      try { return JSON.parse(localStorage.getItem('squash_settings_' + tid) || '{}'); } catch { return {}; }
    },
    async saveTournamentSettings(tid, obj) {
      localStorage.setItem('squash_settings_' + tid, JSON.stringify(obj));
      if (bc) bc.postMessage({ t: 'settings' });
    },
    subscribeSettings(callback) {
      const onMsg = e => { if (e.data && (e.data.t === 'settings' || e.data.t === 'tours')) callback(); };
      const onStorage = e => { if (e.key === 'squash_settings' || (e.key && e.key.indexOf('squash_settings_') === 0)) callback(); };
      if (bc) bc.addEventListener('message', onMsg);
      window.addEventListener('storage', onStorage);
      return () => { if (bc) bc.removeEventListener('message', onMsg); window.removeEventListener('storage', onStorage); };
    },
    async listTournaments() { try { return JSON.parse(localStorage.getItem('squash_tournaments') || '[]'); } catch { return []; } },
    async createTournament(name) {
      const t = { id: 't_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7), name, created_at: new Date().toISOString() };
      const l = await this.listTournaments(); l.push(t);
      localStorage.setItem('squash_tournaments', JSON.stringify(l));
      if (bc) bc.postMessage({ t: 'tours' }); return t;
    },
    async renameTournament(id, name) {
      const l = await this.listTournaments(); const t = l.find(x => x.id === id); if (t) t.name = name;
      localStorage.setItem('squash_tournaments', JSON.stringify(l));
      if (bc) bc.postMessage({ t: 'tours' });
    },
    async deleteTournament(id) {
      let l = await this.listTournaments(); l = l.filter(x => x.id !== id);
      localStorage.setItem('squash_tournaments', JSON.stringify(l));
      await this.deleteMatchesOfTournament(id);
      if (bc) bc.postMessage({ t: 'tours' });
    },
    async deleteMatchesOfTournament(id) {
      const rows = readLS().filter(m => (id ? m.tournament_id !== id : !!m.tournament_id));
      writeLS(rows);
    },
    async deleteMatch(id) { writeLS(readLS().filter(m => m.id !== id)); },
    async adoptOrphans(toId) {
      const rows = readLS(); rows.forEach(m => { if (!m.tournament_id) m.tournament_id = toId; }); writeLS(rows);
    },
    // ---- Anlagen (Katalog) ----
    async listVenues() {
      let vs = []; try { vs = JSON.parse(localStorage.getItem('squash_venues') || '[]'); } catch (e) {}
      return vs.map(v => ({ id: v.id, name: v.name, city: v.city || '', courtCount: (v.courts || []).length }));
    },
    async getVenueCourts(venueId) {
      let vs = []; try { vs = JSON.parse(localStorage.getItem('squash_venues') || '[]'); } catch (e) {}
      const v = vs.find(x => x.id === venueId); const nm = (v && v.courtNames) || {};
      return v ? (v.courts || []).map(c => ({ court_no: c, name: nm[c] || null })) : [];
    },
    async createVenue(name, city, courtCount) {
      let vs = []; try { vs = JSON.parse(localStorage.getItem('squash_venues') || '[]'); } catch (e) {}
      const n = Math.max(0, parseInt(courtCount, 10) || 0), courts = [];
      for (let i = 1; i <= n; i++) courts.push(i);
      const v = { id: 'v_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6), name, city: city || '', courts };
      vs.push(v); localStorage.setItem('squash_venues', JSON.stringify(vs));
      if (bc) bc.postMessage({ t: 'venues' });
      return { id: v.id, name, city: v.city, courtCount: n };
    },
    async setVenueCourtCount(venueId, courtCount) {
      let vs = []; try { vs = JSON.parse(localStorage.getItem('squash_venues') || '[]'); } catch (e) {}
      const v = vs.find(x => x.id === venueId); if (!v) return;
      const n = Math.max(0, parseInt(courtCount, 10) || 0); v.courts = [];
      for (let i = 1; i <= n; i++) v.courts.push(i);
      localStorage.setItem('squash_venues', JSON.stringify(vs)); if (bc) bc.postMessage({ t: 'venues' });
    },
    async deleteVenue(venueId) {
      let vs = []; try { vs = JSON.parse(localStorage.getItem('squash_venues') || '[]'); } catch (e) {}
      localStorage.setItem('squash_venues', JSON.stringify(vs.filter(v => v.id !== venueId)));
      if (bc) bc.postMessage({ t: 'venues' });
    },
    async setVenueCourtNames(venueId, list) {
      let vs = []; try { vs = JSON.parse(localStorage.getItem('squash_venues') || '[]'); } catch (e) {}
      const v = vs.find(x => x.id === venueId); if (!v) return;
      v.courtNames = Object.assign({}, v.courtNames || {});
      (list || []).forEach(c => { const n = (c.name != null && String(c.name).trim()) || '';
        if (n) v.courtNames[c.court_no] = n; else delete v.courtNames[c.court_no]; });
      localStorage.setItem('squash_venues', JSON.stringify(vs)); if (bc) bc.postMessage({ t: 'venues' });
    },
    // ---- Turnier <-> Location ----
    async getTournamentVenues(tid) {
      let ids = []; try { ids = JSON.parse(localStorage.getItem('squash_tvenues_' + tid) || '[]'); } catch (e) {}
      let vs = []; try { vs = JSON.parse(localStorage.getItem('squash_venues') || '[]'); } catch (e) {}
      return ids.map((id, i) => { const v = vs.find(x => x.id === id) || {}; return { venue_id: id, sort: i, name: v.name || '', city: v.city || '' }; });
    },
    async setTournamentVenues(tid, venueIds) {
      localStorage.setItem('squash_tvenues_' + tid, JSON.stringify(venueIds || []));
      if (bc) bc.postMessage({ t: 'venues' });
    },
    // ---- Turnier-Courts ----
    async getTournamentCourts(tid) {
      try { return JSON.parse(localStorage.getItem('squash_tcourts_' + tid) || '[]'); } catch (e) { return []; }
    },
    async setTournamentCourts(tid, venueId, courts) {
      let all = []; try { all = JSON.parse(localStorage.getItem('squash_tcourts_' + tid) || '[]'); } catch (e) {}
      all = all.filter(c => c.venue_id !== venueId);
      (courts || []).forEach((c, i) => all.push({ venue_id: venueId, court_no: c.court_no, function: c.function || 'normal', sort: c.sort != null ? c.sort : i }));
      localStorage.setItem('squash_tcourts_' + tid, JSON.stringify(all));
      if (bc) bc.postMessage({ t: 'venues' });
    },
    subscribeTournaments(callback) {
      const onMsg = e => { if (e.data && e.data.t === 'tours') callback(); };
      const onStorage = e => { if (e.key === 'squash_tournaments') callback(); };
      if (bc) bc.addEventListener('message', onMsg);
      window.addEventListener('storage', onStorage);
      return () => { if (bc) bc.removeEventListener('message', onMsg); window.removeEventListener('storage', onStorage); };
    },
  };

  const backend = useSupabase ? SupabaseStore : LocalStore;
  if (useSupabase) initSupabase();

  // =============== TEAMTURNIER: Wertung (Spiele · Sätze · Punkte) ===============
  // Standard-Team-Points (entspricht dem League-Planner-Screen):
  const DEFAULT_TEAM_POINTS = {
    scoring: 'ppm',                                   // Points Per Match
    matchWon: 2, matchDraw: 1, matchLost: 1,          // Points Per Match
    bonusMatchWon: 1, bonusMatchDraw: 0, bonusMatchLost: 0,
    bonusRubberWon: 1, bonusRubberDraw: 0, bonusRubberLost: 0,
    positions: 6,
  };

  // Ein einzelnes Einzel (match-Zeile) auswerten -> {g1,g2,p1,p2,done,winner,started}
  function rubberTally(m) {
    const t = { g1: 0, g2: 0, p1: 0, p2: 0, done: false, winner: 0, started: false };
    const s = m && m.state;
    if (s && s.games) {
      t.started = (s.status && s.status !== 'warmup') || (s.games.length > 0) || (s.cur && (s.cur.p1 || s.cur.p2));
      (s.games || []).forEach(g => { t.p1 += g.p1 || 0; t.p2 += g.p2 || 0;
        if (g.winner === 1) t.g1++; else if (g.winner === 2) t.g2++; });
      if (s.cur) { t.p1 += s.cur.p1 || 0; t.p2 += s.cur.p2 || 0; }
      if (s.status === 'finished') { t.done = true; t.winner = s.matchWinner || 0; }
    } else if (m && m.score_text) {                   // aus Import/Backup ohne Live-State
      String(m.score_text).trim().split(/\s+/).forEach(seg => {
        const mm = seg.match(/^(\d+)-(\d+)$/); if (!mm) return;
        const a = +mm[1], b = +mm[2]; t.p1 += a; t.p2 += b;
        if (a > b) t.g1++; else if (b > a) t.g2++; t.started = true;
      });
      if (m.winner) { t.done = true; t.winner = m.winner; }
      else if (t.g1 || t.g2) { t.done = true; t.winner = t.g1 > t.g2 ? 1 : (t.g2 > t.g1 ? 2 : 0); }
    }
    if (m && m.status === 'confirmed') { t.done = true; if (!t.winner && m.winner) t.winner = m.winner; }
    return t;
  }

  // Gesamtstand einer Begegnung aus ihren Einzeln
  function computeTieScore(rubbers, cfg) {
    cfg = Object.assign({}, DEFAULT_TEAM_POINTS, cfg || {});
    const sc = { rubbers: [0, 0], games: [0, 0], points: [0, 0], mpts: [0, 0],
                 winner: 0, done: 0, total: (rubbers || []).length, inProgress: false };
    (rubbers || []).forEach(m => {
      const t = rubberTally(m);
      sc.games[0] += t.g1; sc.games[1] += t.g2;
      sc.points[0] += t.p1; sc.points[1] += t.p2;
      if (t.done) { sc.done++;
        if (t.winner === 1) sc.rubbers[0]++; else if (t.winner === 2) sc.rubbers[1]++; }
      else if (t.started) sc.inProgress = true;
    });
    const need = Math.floor(sc.total / 2) + 1;
    if (sc.total > 0) {
      if (sc.rubbers[0] >= need) sc.winner = 1;
      else if (sc.rubbers[1] >= need) sc.winner = 2;
      else if (sc.done === sc.total) sc.winner = sc.rubbers[0] > sc.rubbers[1] ? 1 : (sc.rubbers[1] > sc.rubbers[0] ? 2 : 0);
    }
    // Begegnungs-/Tabellenpunkte erst, wenn alle Einzel fertig sind
    if (sc.total > 0 && sc.done === sc.total) {
      const mp = (res) => res === 'won' ? cfg.matchWon : res === 'draw' ? cfg.matchDraw : cfg.matchLost;
      const bm = (res) => res === 'won' ? cfg.bonusMatchWon : res === 'draw' ? cfg.bonusMatchDraw : cfg.bonusMatchLost;
      const res0 = sc.rubbers[0] > sc.rubbers[1] ? 'won' : (sc.rubbers[0] < sc.rubbers[1] ? 'lost' : 'draw');
      const res1 = sc.rubbers[1] > sc.rubbers[0] ? 'won' : (sc.rubbers[1] < sc.rubbers[0] ? 'lost' : 'draw');
      sc.mpts[0] = mp(res0) + bm(res0) + sc.rubbers[0] * cfg.bonusRubberWon;
      sc.mpts[1] = mp(res1) + bm(res1) + sc.rubbers[1] * cfg.bonusRubberWon;
    }
    return sc;
  }

  let ACTIVE; // undefined = noch nicht geladen, null = kein aktives Turnier, sonst id
  const ACTIVE_KEY = 'squash_active_tournament';
  // Reihenfolge: 1) URL ?t=  2) dieser Browser-Tab (sessionStorage)  3) Gerät (localStorage)  4) alte globale Einstellung
  // -> in zwei Tabs desselben Browsers können zwei verschiedene Turniere laufen.
  async function ensureActive() {
    if (ACTIVE === undefined) {
      // 1) Turnier aus der URL (?t=<id>) hat Vorrang – gilt nur für diesen Tab, ändert nicht das Geräte-Turnier
      let fromUrl = null;
      try { fromUrl = new URLSearchParams(location.search).get('t'); } catch (e) {}
      if (fromUrl) {
        ACTIVE = fromUrl;
        try { sessionStorage.setItem(ACTIVE_KEY, fromUrl); } catch (e) {}
        return ACTIVE;
      }
      // 2) Turnier dieses Tabs (z. B. nach Neuladen)
      let tv = null;
      try { tv = sessionStorage.getItem(ACTIVE_KEY); } catch (e) {}
      if (tv) { ACTIVE = tv; return ACTIVE; }
      // 3) Sonst pro Gerät gespeichertes Turnier
      let v = null;
      try { v = localStorage.getItem(ACTIVE_KEY); } catch (e) {}
      if (v !== null) {
        ACTIVE = v || null;                 // '' = bewusst kein Turnier
      } else {
        // 3) Einmalige Übernahme des bisher global gespeicherten aktiven Turniers
        try { const s = await backend.getSettingsRaw(); ACTIVE = (s && s.activeTournament) || null; }
        catch (e) { ACTIVE = null; }
        try { localStorage.setItem(ACTIVE_KEY, ACTIVE || ''); } catch (e) {}
      }
    }
    return ACTIVE;
  }

  // ---- Gleichzeitige gleiche Anfragen zusammenlegen ----
  // Rufen mehrere Programmteile beim Start parallel dieselben Daten ab (Einstellungen, Locations, Courts,
  // Turnierliste), geht nur EINE Anfrage an den Server; alle Aufrufer bekommen eine eigene Kopie.
  // Es wird nur die gerade LAUFENDE Anfrage geteilt (kein Zwischenspeicher) -> nie veraltete Daten.
  const INFLIGHT = {};
  const clone = (v) => { try { return (typeof structuredClone === 'function') ? structuredClone(v) : JSON.parse(JSON.stringify(v)); } catch (e) { return v; } };
  function shared(key, fn) {
    let p = INFLIGHT[key];
    if (!p) {
      p = INFLIGHT[key] = Promise.resolve().then(fn);
      const done = () => { if (INFLIGHT[key] === p) delete INFLIGHT[key]; };
      p.then(done, done);
    }
    return p.then(clone);
  }
  // nach dem Schreiben: laufende (evtl. veraltete) Anfrage nicht mehr weiterreichen
  function dropShared(prefix) { Object.keys(INFLIGHT).forEach(k => { if (k.indexOf(prefix) === 0) delete INFLIGHT[k]; }); }

  // Realtime-Abos merken, damit sie bei einem Turnierwechsel im selben Tab neu (gefiltert) verbunden werden
  const SUBS = [];
  function bindSub(sub) {
    try { if (sub.off) sub.off(); } catch (e) {}
    sub.off = null;
    const tid = ACTIVE || null;
    sub.off = backend[sub.kind](sub.cb, tid);
  }
  function liveSub(kind, cb) {
    const sub = { kind, cb, off: null, dead: false };
    SUBS.push(sub);
    ensureActive().then(() => { if (!sub.dead) bindSub(sub); }).catch(() => { if (!sub.dead) bindSub(sub); });
    return () => { sub.dead = true; try { if (sub.off) sub.off(); } catch (e) {} const i = SUBS.indexOf(sub); if (i >= 0) SUBS.splice(i, 1); };
  }
  function rebindSubs() { SUBS.forEach(s => { if (!s.dead) bindSub(s); }); }

  // ---- Highlights: Standardliste + feste Option „Platz 3/4“ (in jedem Turnier vorhanden) ----
  const HL_DEFAULT = ['Viertelfinale', 'Halbfinale', 'Platz 3/4', 'Finale'];
  const HL_FIXED = 'Platz 3/4';
  function withFixedHighlights(list) {
    const l = (Array.isArray(list) ? list : []).map(s => String(s == null ? '' : s).trim()).filter(Boolean);
    if (!l.length) return HL_DEFAULT.slice();
    if (l.some(s => /platz\s*3\s*\/\s*4/i.test(s))) return l;
    const i = l.findIndex(s => /^finale$/i.test(s));        // vor „Finale“ einsortieren, sonst ans Ende
    if (i >= 0) l.splice(i, 0, HL_FIXED); else l.push(HL_FIXED);
    return l;
  }

  return {
    mode: backend.mode,
    ready: useSupabase,
    client: () => (useSupabase ? sb : null),
    async listMatches() {
      await ensureActive();
      const all = await backend.listMatches(ACTIVE || null);
      return ACTIVE ? all.filter(m => m.tournament_id === ACTIVE)
                    : all.filter(m => !m.tournament_id);
    },
    getMatch: (...a) => backend.getMatch(...a),
    updateMatch: (...a) => backend.updateMatch(...a),
    async insertMatch(match) { await ensureActive();
      const row = Object.assign({}, match);
      if (row.tournament_id === undefined) row.tournament_id = ACTIVE || null;
      return backend.insertMatch(row); },
    async insertMany(list) { await ensureActive();
      return backend.insertMany((list || []).map(m => {
        const row = Object.assign({}, m);
        if (row.tournament_id === undefined) row.tournament_id = ACTIVE || null;
        return row; })); },
    async deleteAll() { await ensureActive(); return backend.deleteMatchesOfTournament(ACTIVE || null); },
    async deleteMatch(id) { return backend.deleteMatch(id); },
    async setAllBestOf(bestOf) { await ensureActive(); return backend.setAllBestOf(bestOf, ACTIVE || null); },
    subscribeAll: (cb) => liveSub('subscribeAll', cb),
    subscribeCourt: (courtId, cb) => liveSub('subscribeAll', cb),
    subscribeSettings: (cb) => liveSub('subscribeSettings', cb),
    subscribeTournaments: (...a) => backend.subscribeTournaments(...a),

    // ---- Begegnungen (Teamturnier) ----
    async listTies() {
      await ensureActive();
      const all = await backend.listTies(ACTIVE || null);
      return ACTIVE ? all.filter(t => t.tournament_id === ACTIVE)
                    : all.filter(t => !t.tournament_id);
    },
    getTie: (...a) => backend.getTie(...a),
    async insertTie(tie) {
      await ensureActive();
      const row = Object.assign({}, tie);
      if (row.tournament_id === undefined) row.tournament_id = ACTIVE || null;
      return backend.insertTie(row);
    },
    updateTie: (...a) => backend.updateTie(...a),
    deleteTie: (...a) => backend.deleteTie(...a),
    matchesByTie: (...a) => backend.matchesByTie(...a),
    subscribeTies: (cb) => liveSub('subscribeTies', cb),
    // Einzel wieder freigeben (Admin): zurück auf "scheduled", Court frei
    async releaseRubber(id) { return backend.updateMatch(id, { status: 'scheduled', court_id: null }); },
    // reine Helfer (auch für court.html / index.html)
    computeTieScore: (rubbers, cfg) => computeTieScore(rubbers, cfg),
    rubberTally: (m) => rubberTally(m),
    DEFAULT_TEAM_POINTS,
    async teamPoints() { const s = await this.getSettings(); return Object.assign({}, DEFAULT_TEAM_POINTS, s.teamPoints || {}); },
    async getMode() { const s = await this.getSettings(); return s.tourMode === 'team' ? 'team' : 'single'; },

    // ---- Turniere ----
    listTournaments: () => shared('tours', () => backend.listTournaments()),
    async createTournament(name) {
      dropShared('tours'); const t = await backend.createTournament(name); dropShared('tours');
      // Anzeigename des neuen Turniers = eingegebener Name (nicht der globale Altname)
      try { if (t && t.id) { await backend.saveTournamentSettings(t.id, { tournamentName: String(name || '').trim() }); dropShared('settings'); } } catch (e) {}
      return t;
    },
    async renameTournament(id, name) {
      let old = '';
      try { const l = await backend.listTournaments(); const x = (l || []).find(y => y.id === id); old = x ? String(x.name || '') : ''; } catch (e) {}
      dropShared('tours'); const r = await backend.renameTournament(id, name); dropShared('tours');
      // Anzeigename mitziehen, solange er nicht bewusst anders gesetzt wurde
      try {
        const ts = await backend.getTournamentSettings(id) || {};
        const cur = String(ts.tournamentName || '').trim();
        if (!cur || cur === old.trim()) { await backend.saveTournamentSettings(id, Object.assign({}, ts, { tournamentName: String(name || '').trim() })); dropShared('settings'); }
      } catch (e) {}
      return r;
    },
    async deleteTournament(...a) { dropShared('tours'); const r = await backend.deleteTournament(...a); dropShared('tours'); return r; },
    // Archivieren: Kennzeichen in den Turnier-Einstellungen (settings.archived) – Daten bleiben vollständig erhalten
    async setTournamentArchived(id, on) {
      let t = {}; try { t = await backend.getTournamentSettings(id) || {}; } catch (e) { t = {}; }
      t = Object.assign({}, t); if (on) { t.archived = true; t.archivedAt = new Date().toISOString(); } else { delete t.archived; delete t.archivedAt; }
      dropShared('tours'); dropShared('settings');
      await backend.saveTournamentSettings(id, t);
    },
    isArchived(t) { return !!(t && t.settings && t.settings.archived); },
    activeTournament() { return ACTIVE || null; },
    ensureActiveTournament() { return ensureActive(); },
    async setActiveTournament(id) {
      const changed = (ACTIVE || null) !== (id || null);
      ACTIVE = id || null;
      try { sessionStorage.setItem(ACTIVE_KEY, ACTIVE || ''); } catch (e) {}   // dieser Tab
      try { localStorage.setItem(ACTIVE_KEY, ACTIVE || ''); } catch (e) {}     // Vorgabe für neue Tabs/Geräte-Start
      if (changed) rebindSubs();                                               // Realtime auf das neue Turnier umhängen
    },
    async adoptOrphans() { await ensureActive(); if (!ACTIVE) throw new Error('Kein aktives Turnier ausgewählt.'); await backend.adoptOrphans(ACTIVE); },

    // ---- Anlagen / Locations / Courts ----
    listVenues() { return backend.listVenues(); },
    getVenueCourts(venueId) { return backend.getVenueCourts(venueId); },
    createVenue(name, city, courtCount) { return backend.createVenue(name, city, courtCount); },
    setVenueCourtCount(venueId, n) { return backend.setVenueCourtCount(venueId, n); },
    deleteVenue(venueId) { return backend.deleteVenue(venueId); },
    setVenueCourtNames(venueId, list) { return backend.setVenueCourtNames(venueId, list); },
    // Court-Namen der genutzten Courts in die Turnier-Einstellungen spiegeln.
    // So kennen alle Anzeigen (auch ohne Login, z. B. OBS/TV) die Namen über die normalen Turnier-Settings.
    //  courtNames:      { '<venueId>|<courtNo>': 'Glascourt' }
    //  courtNamesByNo:  { '<courtNo>': 'Glascourt' }   (für Seiten ohne loc=)
    async syncCourtNames(tid) {
      tid = tid || (await ensureActive()); if (!tid) return;
      let tv = [], tc = [];
      try { tv = await backend.getTournamentVenues(tid); } catch (e) {}
      try { tc = await backend.getTournamentCourts(tid); } catch (e) {}
      const byKey = {}, byNo = {};
      for (const v of tv.slice().sort((a, b) => (a.sort || 0) - (b.sort || 0))) {
        let vc = []; try { vc = await backend.getVenueCourts(v.venue_id); } catch (e) {}
        const used = new Set(tc.filter(c => c.venue_id === v.venue_id).map(c => Number(c.court_no)));
        vc.forEach(c => {
          const no = Number(c.court_no), nm = (c.name != null && String(c.name).trim()) || '';
          if (!nm || !used.has(no)) return;
          byKey[v.venue_id + '|' + no] = nm;
          if (!(no in byNo)) byNo[no] = nm;
        });
      }
      // nur schreiben, wenn sich etwas geändert hat (sonst laden alle Anzeigen unnötig neu)
      let cur = {}; try { cur = await backend.getTournamentSettings(tid) || {}; } catch (e) {}
      const same = (a, b) => JSON.stringify(a || {}, Object.keys(a || {}).sort()) === JSON.stringify(b || {}, Object.keys(b || {}).sort());
      if (same(cur.courtNames, byKey) && same(cur.courtNamesByNo, byNo)) return false;
      await this.saveSettings({ courtNames: byKey, courtNamesByNo: byNo }, tid);
      return true;
    },
    async getTournamentVenues(tid) { tid = tid || (await ensureActive()); if (!tid) return []; return shared('tv|' + tid, () => backend.getTournamentVenues(tid)); },
    async setTournamentVenues(ids, tid) { tid = tid || (await ensureActive()); if (!tid) throw new Error('Kein aktives Turnier.'); dropShared('tv|'); const r = await backend.setTournamentVenues(tid, ids); dropShared('tv|'); return r; },
    async getTournamentCourts(tid) { tid = tid || (await ensureActive()); if (!tid) return []; return shared('tc|' + tid, () => backend.getTournamentCourts(tid)); },
    async setTournamentCourts(venueId, courts, tid) { tid = tid || (await ensureActive()); if (!tid) throw new Error('Kein aktives Turnier.'); dropShared('tc|'); const r = await backend.setTournamentCourts(tid, venueId, courts); dropShared('tc|'); return r; },
    // Hilfsfunktion für die Index-/Anzeige-Filterung: genutzte Court-Nummern
    async usedCourtNumbers(tid, venueId) {
      tid = tid || (await ensureActive()); if (!tid) return [];
      let cs = await backend.getTournamentCourts(tid);
      if (venueId) cs = cs.filter(c => c.venue_id === venueId);
      return cs.slice().sort((a, b) => (a.sort - b.sort) || (a.court_no - b.court_no)).map(c => c.court_no);
    },

    // ---- Backup ----
    async exportBackup() {
      await ensureActive();
      const tours = await backend.listTournaments().catch(() => []);
      const t = tours.find(x => x.id === ACTIVE) || null;
      const all = await backend.listMatches();
      const matches = (ACTIVE ? all.filter(m => m.tournament_id === ACTIVE) : all.filter(m => !m.tournament_id))
        .map(m => { const c = Object.assign({}, m); delete c.id; delete c.created_at; delete c.updated_at; delete c.tournament_id; return c; });
      return { type: 'squash-backup', version: 1, exportedAt: new Date().toISOString(),
               tournament: { name: t ? t.name : (ACTIVE ? 'Turnier' : 'Ohne Turnier') }, matches };
    },
    async importBackup(obj, opts) {
      opts = opts || {};
      if (!obj || obj.type !== 'squash-backup' || !Array.isArray(obj.matches))
        throw new Error('Ungültige Backup-Datei');
      const name = opts.name || ((obj.tournament && obj.tournament.name) || 'Import') ;
      const t = await backend.createTournament(name);
      const rows = obj.matches.map(m => { const c = Object.assign({}, m);
        delete c.id; delete c.created_at; delete c.updated_at; c.tournament_id = t.id; return c; });
      if (rows.length) await backend.insertMany(rows);
      return t;
    },

    // ---- Einstellungen (mit Standardwerten aus CONFIG) ----
    _defaults() {
      const c = window.CONFIG || {};
      return {
        tournamentName: c.TOURNAMENT_NAME || 'Squash Turnier',
        courts: c.COURTS || [1,2,3,4,5,6],
        autoAssign: !!c.AUTO_ASSIGN,
        green: c.GREEN || '#82F84E',
        logoUrl: c.LOGO_URL || '',
        backgroundUrl: c.BACKGROUND_URL || '',
        bgOpacity: (c.BG_OPACITY != null ? c.BG_OPACITY : 0.5),
        warmupP1: 120,      // Aufwärmen Phase 1 (Sek)
        warmupP2: 120,      // Aufwärmen Phase 2 (Sek, nach Seitenwechsel)
        warmupFinal: 60,    // letzte Minute vor Spielbeginn
        restSeconds: 120,   // Pause zwischen den Sätzen (Sek)
        liveRotate: 12,     // Live-Anzeige: Sekunden pro Ansicht
        liveMode: 'rotate', // 'live' | 'prep' | 'done' | 'rotate'
        sponsors: [],       // Sponsor-Logos (URLs/DataURLs) für die Live-Leiste
        highlightLabels: HL_DEFAULT.slice(),       // Presets für Highlight-Markierung
        activeTournament: null,
        tourMode: 'single',                 // 'single' = Einzelturnier | 'team' = Teamturnier
        teamPoints: DEFAULT_TEAM_POINTS,    // Team-Wertung (Begegnungs-/Tabellenpunkte)
      };
    },
    async getSettings() {
      await ensureActive();                  // aktives Turnier pro Gerät (localStorage)
      const tid = ACTIVE || null;
      const raw = await shared('settings|' + (tid || ''), async () => {
        // globale + Turnier-Einstellungen GLEICHZEITIG laden (vorher nacheinander = doppelte Wartezeit)
        const [g, t, tours] = await Promise.all([
          backend.getSettingsRaw().catch(() => ({})),
          (tid && backend.getTournamentSettings) ? backend.getTournamentSettings(tid).catch(() => ({})) : Promise.resolve({}),
          tid ? shared('tours', () => backend.listTournaments()).catch(() => []) : Promise.resolve([]),
        ]);
        const tour = (tours || []).find(x => x.id === tid);
        return { g: g || {}, t: t || {}, tname: tour ? String(tour.name || '') : '' };
      });
      // Leere Bild-Felder im Turnier (z. B. Logo nie eingetragen) überschreiben das allgemeine Logo nicht
      const t = Object.assign({}, raw.t || {});
      ['logoUrl', 'backgroundUrl'].forEach(k => { if (t[k] == null || String(t[k]).trim() === '') delete t[k]; });
      // Reihenfolge: Standardwerte < globale Settings < Turnier-Settings
      const out = Object.assign(this._defaults(), raw.g || {}, t);
      // Turnier-Anzeigename gehört immer zum Turnier: eigener Wert, sonst Turniername – nie der globale Altwert.
      // (War der globale Name versehentlich ins Turnier übernommen worden, gilt ebenfalls der Turniername.)
      if (tid) {
        const own = String((raw.t && raw.t.tournamentName) || '').trim();
        const glob = String((raw.g && raw.g.tournamentName) || '').trim();
        const leaked = own && glob && own === glob && raw.tname && raw.tname.trim() !== own;
        out.tournamentName = (own && !leaked) ? own : (raw.tname || own || out.tournamentName);
      }
      out.highlightLabels = withFixedHighlights(out.highlightLabels);
      return out;
    },
    HL_DEFAULT,
    // tid optional: Einstellungen eines bestimmten Turniers speichern, ohne das aktive Turnier zu wechseln
    async saveSettings(patch, tid) {
      patch = patch || {};
      await ensureActive();
      dropShared('settings');
      // aktives Turnier wird pro Gerät gespeichert (nicht global)
      if (!tid && 'activeTournament' in patch) { await this.setActiveTournament(patch.activeTournament); }
      const rest = Object.assign({}, patch); delete rest.activeTournament;
      if (Object.keys(rest).length === 0) return;
      const target = tid || ACTIVE;
      if (target && backend.getTournamentSettings && backend.saveTournamentSettings) {
        let t = {};
        try { t = await backend.getTournamentSettings(target) || {}; } catch (e) { t = {}; }
        await backend.saveTournamentSettings(target, Object.assign({}, t, rest));
      } else {
        let g = {};
        try { g = await backend.getSettingsRaw(); } catch (e) { g = {}; }
        await backend.saveSettingsRaw(Object.assign({}, g, rest));
      }
      dropShared('settings');
    },

    // nächstes geplantes Spiel eines Courts (nach Uhrzeit, im aktiven Turnier)
    async nextScheduledForCourt(courtNo) {
      const nn=v=>{ const s=String(v==null?'':v).replace(/^#+/,'').match(/\d+/); return s?parseInt(s[0],10):999999; };
      const all = await this.listMatches();
      return all.filter(m => m.status === 'scheduled' && m.court_no === courtNo)
        .sort((a, b) => (a.sort_ts || 0) - (b.sort_ts || 0) || nn(a.match_no)-nn(b.match_no))[0] || null;
    },

    async assignToCourt(matchId, courtId, bestOf) {
      const all = await this.listMatches();
      const busy = all.find(m => m.court_id === courtId && m.status === 'live');
      if (busy) throw new Error('Court ' + courtId + ' ist belegt.');
      await backend.updateMatch(matchId, {
        court_id: courtId, status: 'live', best_of: bestOf,
        state: null, result: null, winner: null,
      });
    },
    // Recovery: Spiel erneut auf einen Court schicken – Spielstand (state) bleibt erhalten
    async resendToCourt(matchId, courtId, venueId) {
      const all = await this.listMatches();
      const busy = all.find(m => m.court_id === courtId && m.status === 'live' && m.id !== matchId);
      if (busy) throw new Error('Court ' + courtId + ' ist belegt (anderes Spiel läuft).');
      const patch = { court_id: courtId, status: 'live' };
      if (venueId) patch.venue_id = venueId;
      await backend.updateMatch(matchId, patch);   // KEIN state:null -> letzter Spielstand bleibt
    },
    async confirmResult(matchId) {
      await backend.updateMatch(matchId, { status: 'confirmed', court_id: null });
    },
    async unassign(matchId) {
      await backend.updateMatch(matchId, {
        court_id: null, status: 'scheduled', state: null, result: null, winner: null });
    },
  };
})();
try { window.Store = Store; } catch (e) {}

// =====================================================================
//  LIVE-FEED: Spielstand direkt vom Tablet (Supabase-Realtime-Broadcast)
//  Das Tablet (court.html) sendet bei jeder Eingabe seinen Stand auf dem Kanal
//  'mgtp-ctrl-<Turnier-ID>' (Event 'tablet'). Anzeigen übernehmen ihn sofort,
//  ohne auf Datenbank-Schreiben + Neuladen zu warten.
//  Die Datenbank bleibt maßgeblich:
//   - übernommen wird nur für Spiele, die laut Datenbank LIVE auf genau diesem Court sind
//   - sobald die Datenbank denselben oder einen neueren Stand hat (state.lrev >= rev), gilt sie
//   - ohne neue Nachricht verfällt der Broadcast-Stand nach 10 s
// =====================================================================
const LiveFeed = (() => {
  const OV = {};                 // matchId -> { state, rev, at, court, venue }
  const TTL = 10000;
  let ch = null, cb = null, lastAt = 0, curTid = null;
  function start(tid, onUpdate) {
    cb = onUpdate || cb;
    let sb = null; try { sb = Store.client(); } catch (e) {}
    if (!sb || !sb.channel || !tid) return !!ch;
    if (ch && curTid === tid) return true;                          // schon verbunden
    if (ch) { try { sb.removeChannel(ch); } catch (e) {} ch = null; } // Turnier gewechselt -> neu verbinden
    curTid = tid;
    try {
      ch = sb.channel('mgtp-ctrl-' + tid, { config: { broadcast: { self: false } } });
      ch.on('broadcast', { event: 'tablet' }, (msg) => {
        const p = msg && msg.payload;
        if (!p || !p.matchId || !p.state) return;
        OV[p.matchId] = { state: p.state, rev: Number(p.rev) || 0, at: Date.now(), sentAt: Number(p.at) || 0,
                          court: Number(p.court), venue: p.venue || '' };
        lastAt = Date.now();
        if (cb) { try { cb(p); } catch (e) { console.warn('[livefeed]', e); } }
      }).subscribe();
      return true;
    } catch (e) { ch = null; return false; }
  }
  function mergeOne(m) {
    if (!m || !m.id) return m;
    const o = OV[m.id]; if (!o) return m;
    if (Date.now() - o.at > TTL) { delete OV[m.id]; return m; }
    if (m.status !== 'live' || Number(m.court_id) !== o.court) return m;           // nur laufendes Spiel auf genau diesem Court
    if (o.venue && m.venue_id && o.venue !== m.venue_id) return m;
    const dbRev = Number(m.state && m.state.lrev) || 0;
    if (dbRev && dbRev >= o.rev) { delete OV[m.id]; return m; }                     // Datenbank ist aktuell(er)
    return Object.assign({}, m, { state: Object.assign({}, m.state || {}, o.state) });
  }
  function apply(list) { return (list || []).map(mergeOne); }
  // Broadcast in eine vorhandene Liste einspielen -> geänderte Liste (oder null, wenn das Spiel nicht live in der Liste ist)
  function patch(list, p) {
    const i = (list || []).findIndex(m => m.id === p.matchId); if (i < 0) return null;
    const merged = mergeOne(list[i]); if (merged === list[i]) return null;
    const out = list.slice(); out[i] = merged; return out;
  }
  function info(id) { const o = OV[id]; return o ? { ageMs: Date.now() - o.at, latencyMs: o.sentAt ? (o.at - o.sentAt) : null } : null; }
  return { start, apply, mergeOne, patch, info, active: () => !!ch, lastAt: () => lastAt };
})();
try { window.LiveFeed = LiveFeed; } catch (e) {}

// =====================================================================
//  LOKALER ZWISCHENSPEICHER (IndexedDB) – letzter Stand je Turnier
//  Nur zum schnellen Anzeigen beim Öffnen eines Turniers. Der Server bleibt maßgeblich:
//  Seiten zeigen den gespeicherten Stand, sperren Aktionen und ersetzen ihn, sobald die
//  frischen Daten da sind. IndexedDB statt localStorage, weil Spiele inkl. Spielstand
//  schnell mehrere MB groß werden. Ohne IndexedDB (z. B. privater Modus) passiert einfach nichts.
// =====================================================================
const LocalCache = (() => {
  const DB = 'mgtp-cache', ST = 'kv', KEEP = 8;           // höchstens 8 Turniere aufheben
  let dbp = null;
  function db() {
    if (dbp) return dbp;
    dbp = new Promise((res, rej) => {
      try {
        if (!window.indexedDB) return rej(new Error('kein IndexedDB'));
        const r = indexedDB.open(DB, 1);
        r.onupgradeneeded = () => { r.result.createObjectStore(ST); };
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
        r.onblocked = () => rej(new Error('IndexedDB blockiert'));
      } catch (e) { rej(e); }
    });
    dbp.catch(() => { dbp = null; });
    return dbp;
  }
  function tx(mode, fn) {
    return db().then(d => new Promise((res, rej) => {
      const t = d.transaction(ST, mode), s = t.objectStore(ST);
      let out; const r = fn(s); if (r) r.onsuccess = () => { out = r.result; };
      t.oncomplete = () => res(out); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
    }));
  }
  async function get(key) { try { return (await tx('readonly', s => s.get(key))) || null; } catch (e) { return null; } }
  async function set(key, val) {
    try {
      await tx('readwrite', s => s.put(Object.assign({ at: Date.now() }, val), key));
      // aufräumen: nur die zuletzt benutzten Turniere behalten
      let idx = []; try { idx = JSON.parse(localStorage.getItem('mgtp_cache_idx') || '[]'); } catch (e) {}
      idx = idx.filter(x => x && x.k !== key); idx.unshift({ k: key, at: Date.now() });
      const drop = idx.slice(KEEP); idx = idx.slice(0, KEEP);
      try { localStorage.setItem('mgtp_cache_idx', JSON.stringify(idx)); } catch (e) {}
      for (const x of drop) { try { await tx('readwrite', s => s.delete(x.k)); } catch (e) {} }
      return true;
    } catch (e) { return false; }
  }
  async function del(key) { try { await tx('readwrite', s => s.delete(key)); } catch (e) {} }
  return { get, set, del };
})();
try { window.LocalCache = LocalCache; } catch (e) {}

// Öffentliche RPC ohne supabase-js (reines fetch) – für Anzeigen ohne Login (OBS, TV, Handy)
async function rpcPublic(fn, args) {
  const c = window.CONFIG || {};
  const r = await fetch(c.SUPABASE_URL + '/rest/v1/rpc/' + fn, {
    method: 'POST',
    headers: { 'apikey': c.SUPABASE_ANON_KEY, 'Authorization': 'Bearer ' + c.SUPABASE_ANON_KEY,
               'Content-Type': 'application/json' },
    body: JSON.stringify(args || {}), cache: 'no-store'
  });
  if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + (await r.text()));
  return r.json();
}

// =====================================================================
//  GEMEINSAME HELFER
// =====================================================================

// Ländername -> ISO-Code (für Flaggen). 'eng'/'sct'/'wls' = UK-Subdivisionen.
const COUNTRY_ISO = {
  'austria':'at','belgium':'be','bulgaria':'bg','czech republic':'cz','czechia':'cz','denmark':'dk',
  'egypt':'eg','england':'eng','estonia':'ee','finland':'fi','france':'fr','germany':'de',
  'hungary':'hu','ireland':'ie','latvia':'lv','lithuania':'lt','mauritius':'mu',
  'netherlands':'nl','norway':'no','poland':'pl','portugal':'pt','romania':'ro','spain':'es',
  'sweden':'se','switzerland':'ch','turkiye':'tr','türkiye':'tr','turkey':'tr','ukraine':'ua',
  'scotland':'sct','wales':'wls','usa':'us','united states':'us','canada':'ca','india':'in',
  'australia':'au','japan':'jp','malaysia':'my','hong kong':'hk','italy':'it','greece':'gr',
  'luxembourg':'lu','slovenia':'si','slovakia':'sk','croatia':'hr','iceland':'is','serbia':'rs',
  // erweitert
  'afghanistan':'af','albania':'al','algeria':'dz','andorra':'ad','argentina':'ar','armenia':'am',
  'azerbaijan':'az','bahrain':'bh','bangladesh':'bd','belarus':'by','bolivia':'bo',
  'bosnia and herzegovina':'ba','bosnia':'ba','brazil':'br','chile':'cl','china':'cn',
  'chinese taipei':'tw','taiwan':'tw','colombia':'co','costa rica':'cr','cyprus':'cy',
  'ecuador':'ec','el salvador':'sv','georgia':'ge','gibraltar':'gi','great britain':'gb',
  'united kingdom':'gb','uk':'gb','guatemala':'gt','indonesia':'id','iran':'ir','iraq':'iq',
  'israel':'il','jamaica':'jm','jordan':'jo','kazakhstan':'kz','kenya':'ke','kosovo':'xk',
  'kuwait':'kw','lebanon':'lb','libya':'ly','liechtenstein':'li','macau':'mo','macao':'mo',
  'malta':'mt','mexico':'mx','moldova':'md','monaco':'mc','montenegro':'me','morocco':'ma',
  'nepal':'np','new zealand':'nz','nigeria':'ng','north macedonia':'mk','macedonia':'mk',
  'oman':'om','pakistan':'pk','panama':'pa','paraguay':'py','peru':'pe','philippines':'ph',
  'qatar':'qa','russia':'ru','saudi arabia':'sa','singapore':'sg','south africa':'za',
  'south korea':'kr','korea':'kr','republic of korea':'kr','sri lanka':'lk','syria':'sy',
  'thailand':'th','trinidad and tobago':'tt','tunisia':'tn','united arab emirates':'ae','uae':'ae',
  'uruguay':'uy','uzbekistan':'uz','venezuela':'ve','vietnam':'vn','zimbabwe':'zw',
  // Deutsche Ländernamen
  'deutschland':'de','österreich':'at','oesterreich':'at','schweiz':'ch','frankreich':'fr',
  'spanien':'es','italien':'it','niederlande':'nl','holland':'nl','belgien':'be','dänemark':'dk',
  'daenemark':'dk','schweden':'se','norwegen':'no','finnland':'fi','polen':'pl','tschechien':'cz',
  'tschechische republik':'cz','ungarn':'hu','irland':'ie','portugal':'pt','griechenland':'gr',
  'türkei':'tr','tuerkei':'tr','ukraine':'ua','russland':'ru','ägypten':'eg','aegypten':'eg',
  'england':'eng','schottland':'sct','wales':'wls','nordirland':'gb','grossbritannien':'gb',
  'großbritannien':'gb','vereinigtes königreich':'gb','vereinigte staaten':'us','usa':'us',
  'kanada':'ca','mexiko':'mx','brasilien':'br','argentinien':'ar','indien':'in','china':'cn',
  'japan':'jp','südkorea':'kr','suedkorea':'kr','südafrika':'za','suedafrika':'za','marokko':'ma',
  'kroatien':'hr','serbien':'rs','slowenien':'si','slowakei':'sk','rumänien':'ro','rumaenien':'ro',
  'bulgarien':'bg','island':'is','estland':'ee','lettland':'lv','litauen':'lt','luxemburg':'lu',
  'malta':'mt','zypern':'cy','katar':'qa','saudi-arabien':'sa','vereinigte arabische emirate':'ae',
  'neuseeland':'nz','australien':'au','malaysia':'my','hongkong':'hk','singapur':'sg',
};
// IOC/FIFA 3-Buchstaben-Codes -> internes Kürzel (inkl. Heimatnationen)
const COUNTRY_CODE3 = {
  eng:'eng',sco:'sct',wal:'wls',nir:'gb',gbr:'gb',
  ger:'de',aut:'at',sui:'ch',fra:'fr',esp:'es',ita:'it',ned:'nl',bel:'be',den:'dk',swe:'se',
  nor:'no',fin:'fi',pol:'pl',cze:'cz',svk:'sk',svn:'si',slo:'si',cro:'hr',srb:'rs',gre:'gr',
  tur:'tr',ukr:'ua',rus:'ru',hun:'hu',irl:'ie',por:'pt',lux:'lu',isl:'is',est:'ee',lat:'lv',
  lva:'lv',ltu:'lt',rou:'ro',bul:'bg',mlt:'mt',cyp:'cy',mon:'mc',lie:'li',and:'ad',smr:'sm',
  gib:'gi',egy:'eg',rsa:'za',mar:'ma',tun:'tn',alg:'dz',dza:'dz',ngr:'ng',nga:'ng',ken:'ke',
  zim:'zw',usa:'us',can:'ca',mex:'mx',bra:'br',arg:'ar',chi:'cl',chl:'cl',col:'co',per:'pe',
  ecu:'ec',uru:'uy',ven:'ve',crc:'cr',gua:'gt',jam:'jm',tto:'tt',ind:'in',pak:'pk',ban:'bd',
  bgd:'bd',sri:'lk',lka:'lk',nep:'np',jpn:'jp',kor:'kr',chn:'cn',tpe:'tw',twn:'tw',hkg:'hk',
  mas:'my',mys:'my',sgp:'sg',tha:'th',ina:'id',idn:'id',phi:'ph',phl:'ph',vie:'vn',vnm:'vn',
  aus:'au',nzl:'nz',qat:'qa',kuw:'kw',ksa:'sa',sau:'sa',uae:'ae',are:'ae',brn:'bh',bhr:'bh',
  oma:'om',omn:'om',jor:'jo',lbn:'lb',isr:'il',iri:'ir',irn:'ir',irq:'iq',syr:'sy',kaz:'kz',
  uzb:'uz',aze:'az',geo:'ge',arm:'am',
  // ergänzt: fehlende IOC-Codes (z. B. AFG kam vom Import, wurde nicht erkannt -> Land/Flagge leer)
  afg:'af',alb:'al',ang:'ao',aru:'aw',bah:'bs',bar:'bb',ber:'bm',bih:'ba',blr:'by',bol:'bo',bot:'bw',
  bru:'bn',cay:'ky',cub:'cu',cmr:'cm',civ:'ci',dom:'do',esa:'sv',fij:'fj',gha:'gh',guy:'gy',hon:'hn',
  isv:'vi',ivb:'vg',kgz:'kg',kos:'xk',lba:'ly',mac:'mo',mad:'mg',mda:'md',mgl:'mn',mkd:'mk',mne:'me',
  mri:'mu',mus:'mu',nam:'na',nca:'ni',pan:'pa',par:'py',pur:'pr',sam:'ws',sen:'sn',sey:'sc',sud:'sd',
  syr:'sy',tan:'tz',tjk:'tj',tkm:'tm',tri:'tt',uga:'ug',zam:'zm',lby:'ly',pry:'py',prk:'kp',
  // ISO-3166-Alpha-3, wo sie vom IOC-Code abweichen
  deu:'de',che:'ch',nld:'nl',dnk:'dk',hrv:'hr',grc:'gr',prt:'pt',bgr:'bg',lva:'lv',mlt:'mt',zaf:'za',
  ury:'uy',kwt:'kw',lbn:'lb',tza:'tz',zmb:'zm',zwe:'zw',bwa:'bw',nga:'ng',
};
function countryToISO(name) {
  if (name == null) return null;
  const s = String(name).trim();
  if (!s) return null;
  const low = s.toLowerCase();
  // interne Sonder-Codes / 2-Buchstaben-ISO unverändert
  if (['eng','sct','wls'].includes(low)) return low;
  if (/^[a-z]{2}$/i.test(s)) return low;
  // 3-Buchstaben-Code (ENG, ESP, GER, …)
  if (/^[a-z]{3}$/i.test(s) && COUNTRY_CODE3[low]) return COUNTRY_CODE3[low];
  // ausgeschriebener Name (deutsch/englisch)
  return COUNTRY_ISO[low] || null;
}
const normCountry = countryToISO;   // zentraler Alias
// Setzung -> Anzeigetext, z.B. "3/4" -> "[3/4]"; leer -> ''
function seedText(seed) { const s = (seed == null ? '' : String(seed)).trim(); return s ? ('[' + s + ']') : ''; }

// ISO-Code -> Flaggen-Emoji (inkl. England/Schottland/Wales)
function flagEmoji(code) {
  if (!code) return '🏳️';
  const c = String(code).toLowerCase();
  const sub = { eng: 'gbeng', sct: 'gbsct', wls: 'gbwls' };
  if (sub[c]) {
    const base = String.fromCodePoint(0x1F3F4);
    const tags = sub[c].split('').map(ch => String.fromCodePoint(0xE0000 + ch.charCodeAt(0))).join('');
    return base + tags + String.fromCodePoint(0xE007F);
  }
  if (c.length !== 2) return '🏳️';
  return c.toUpperCase().replace(/./g, ch => String.fromCodePoint(127397 + ch.charCodeAt(0)));
}

// ---- Deutsche Bundesländer -> Flaggen (Wikimedia Commons) ----
const DE_STATE_FILE = {
  'bw':'Flag of Baden-Württemberg.svg',
  'by':'Flag of Bavaria (striped).svg',
  'be':'Flag of Berlin.svg',
  'bb':'Flag of Brandenburg.svg',
  'hb':'Flag of Bremen.svg',
  'hh':'Flag of Hamburg.svg',
  'he':'Flag of Hesse.svg',
  'mv':'Flag of Mecklenburg-Western Pomerania.svg',
  'ni':'Flag of Lower Saxony.svg',
  'nw':'Flag of North Rhine-Westphalia.svg',
  'rp':'Flag of Rhineland-Palatinate.svg',
  'sl':'Flag of Saarland.svg',
  'sn':'Flag of Saxony.svg',
  'st':'Flag of Saxony-Anhalt (state).svg',
  'sh':'Flag of Schleswig-Holstein.svg',
  'th':'Flag of Thuringia.svg',
};
const DE_STATE_ALIAS = {
  'baden-württemberg':'bw','baden-wuerttemberg':'bw','baden württemberg':'bw','württemberg':'bw',
  'bayern':'by','bavaria':'by',
  'berlin':'be',
  'brandenburg':'bb',
  'bremen':'hb',
  'hamburg':'hh',
  'hessen':'he','hesse':'he',
  'mecklenburg-vorpommern':'mv','mecklenburg vorpommern':'mv','meck-pomm':'mv','mecpom':'mv',
  'niedersachsen':'ni','lower saxony':'ni',
  'nordrhein-westfalen':'nw','nordrhein westfalen':'nw','nrw':'nw','north rhine-westphalia':'nw',
  'rheinland-pfalz':'rp','rheinland pfalz':'rp','rlp':'rp','rhineland-palatinate':'rp',
  'saarland':'sl',
  'sachsen':'sn','saxony':'sn',
  'sachsen-anhalt':'st','sachsen anhalt':'st','saxony-anhalt':'st',
  'schleswig-holstein':'sh','schleswig holstein':'sh',
  'thüringen':'th','thueringen':'th','thuringia':'th',
};
// Bundesland-Eingabe -> Kürzel (bw, by, …) oder null
function regionCode(region) {
  if (!region) return null;
  const k = String(region).toLowerCase().trim();
  if (DE_STATE_FILE[k]) return k;
  return DE_STATE_ALIAS[k] || null;
}
// Bundesland -> Flaggen-URL (Wikimedia), '' wenn unbekannt
function regionFlagUrl(region, width) {
  const c = regionCode(region);
  if (!c) return '';
  const file = DE_STATE_FILE[c];
  return `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(file)}?width=${width || 80}`;
}

// Court-Label -> Nummer. Aliase (z.B. CC=1) zuerst, sonst Ziffern extrahieren.
//  "C2"->2  "C-13"->13  "1"->1  "Court 7"->7  "CC"->1
function courtToNo(label) {
  if (label == null) return null;
  const s = String(label).trim();
  const aliases = (window.CONFIG && window.CONFIG.COURT_ALIASES) || { CC: 1 };
  if (aliases[s.toUpperCase()] != null) return aliases[s.toUpperCase()];
  const m = s.match(/\d+/);
  return m ? parseInt(m[0], 10) : null;
}

// Court-Name aus den Turnier-Einstellungen (s = Store.getSettings()-Ergebnis).
//  courtName(3, venueId, s) -> 'Glascourt' oder '' (kein eigener Name vergeben)
//  courtLabel(3, venueId, s) -> 'Glascourt' bzw. 'Court 3'
function courtName(no, venueId, s) {
  s = s || {}; const n = Number(no); if (!n && n !== 0) return '';
  if (venueId && s.courtNames && s.courtNames[venueId + '|' + n]) return s.courtNames[venueId + '|' + n];
  return (s.courtNamesByNo && s.courtNamesByNo[n]) || '';
}
function courtLabel(no, venueId, s) { return courtName(no, venueId, s) || ('Court ' + no); }

// Court-Funktion/Bezeichnung (s = Store.getSettings()-Ergebnis).
//  Standard: function 'normal' | 'center' | 'semi' (Tabelle tournament_courts)
//  Eigene Bezeichnungen pro Turnier: s.courtLabels (Liste) + s.courtFnCustom { '<venueId>|<courtNo>': 'Ersatzcourt' }
//  courtFnCustom(3, venueId, s)        -> 'Ersatzcourt' oder ''
//  courtFunctionLabel(3, venueId, fn, s) -> 'Ersatzcourt' | 'Center/Finale' | 'Halbfinale' | 'normal'
const COURT_FN_LABEL = { normal: 'normal', center: 'Center/Finale', semi: 'Halbfinale' };
function courtFnCustom(no, venueId, s) {
  const m = (s && s.courtFnCustom) || {}; const n = Number(no);
  if (venueId) return m[venueId + '|' + n] || '';
  const k = Object.keys(m).find(x => Number(x.split('|')[1]) === n);   // Seiten ohne loc=
  return k ? m[k] : '';
}
function courtFunctionLabel(no, venueId, fn, s) {
  return courtFnCustom(no, venueId, s) || COURT_FN_LABEL[fn || 'normal'] || String(fn || '');
}

// "Vorname Nachname (Country)[seed]" -> {name, country, seed}
function parsePlayer(raw) {
  raw = (raw == null ? '' : String(raw)).trim();
  let seed = null, m;
  m = raw.match(/\[([^\]]*)\]\s*$/); if (m) { seed = m[1]; raw = raw.slice(0, m.index).trim(); }
  let country = null, name = raw;
  m = raw.match(/\(([^)]*)\)\s*$/); if (m) { country = (m[1].trim() || null); name = raw.slice(0, m.index).trim(); }
  return { name, country, seed };
}

// "Do 19.02.2026 16:10" -> epoch ms (zum Sortieren) | "16:10" für Anzeige
function parseTimeMs(raw) {
  if (!raw) return null;
  const m = String(raw).match(/(\d{2})\.(\d{2})\.(\d{4})\s+(\d{1,2}):(\d{2})/);
  if (!m) return null;
  return new Date(+m[3], +m[2] - 1, +m[1], +m[4], +m[5]).getTime();
}
function shortTime(raw) {
  if (!raw) return '';
  const m = String(raw).match(/(\d{1,2}:\d{2})\s*$/);
  return m ? m[1] : String(raw);
}
function hasScore(v) { const s=String(v==null?'':v).trim(); if(!s) return false;
  return /\d+\s*[-:]\s*\d+/.test(s) || /\b(w\.?\s?o\.?|walkover|retired|ret\.?|aufg|disq)\b/i.test(s); }
function importKey(event, nr, round, t1, t2) {
  return [event, nr, round, t1, t2].map(x => String(x == null ? '' : x).trim()).join('|');
}
