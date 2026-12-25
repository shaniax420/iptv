'use client';

import { useEffect, useState } from 'react';

const BLANK = {
  xtream: { host: '', username: '', password: '', output: 'm3u8' },
  proxy: { url: '' },
  streamSecret: '',
  bypassMode: 'auto',
};

export default function AdminPage() {
  const [form, setForm] = useState(BLANK);
  const [settingsFilePath, setSettingsFilePath] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState(null); // {kind:'ok'|'err', message:string}
  const [testing, setTesting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    (async () => {
      try {
        const res = await fetch('/api/admin/settings', { cache: 'no-store' });
        if (!res.ok) throw new Error(`GET /api/admin/settings → ${res.status}`);
        const data = await res.json();
        setForm(data.settings);
        setSettingsFilePath(data.settingsFilePath || '');
      } catch (err) {
        setStatus({ kind: 'err', message: `Could not load settings: ${err.message}` });
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  async function save(e) {
    e.preventDefault();
    setSaving(true);
    setStatus(null);
    try {
      const res = await fetch('/api/admin/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(form),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setForm(data.settings);
      setStatus({ kind: 'ok', message: 'Saved. Config + catalogue caches cleared.' });
    } catch (err) {
      setStatus({ kind: 'err', message: err.message });
    } finally {
      setSaving(false);
    }
  }

  function setXtream(patch) {
    setForm((f) => ({ ...f, xtream: { ...f.xtream, ...patch } }));
  }
  function setProxy(patch) {
    setForm((f) => ({ ...f, proxy: { ...f.proxy, ...patch } }));
  }

  async function doTestProxy() {
    setTesting(true);
    setStatus(null);
    try {
      const res = await fetch('/api/admin/test-proxy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ proxyUrl: form.proxy.url || null }),
      });
      const data = await res.json().catch(() => ({}));
      if (data.ok) {
        setStatus({
          kind: 'ok',
          message: `Proxy OK (${data.elapsedMs}ms${data.body ? `, body: ${data.body.replace(/\s+/g, ' ').slice(0, 120)}` : ''}).`,
        });
      } else {
        setStatus({
          kind: 'err',
          message: `Proxy test failed: ${data.error || `HTTP ${res.status}`}`,
        });
      }
    } catch (err) {
      setStatus({ kind: 'err', message: `Proxy test error: ${err.message}` });
    } finally {
      setTesting(false);
    }
  }

  async function doRefresh() {
    setRefreshing(true);
    setStatus(null);
    try {
      const res = await fetch('/api/admin/refresh', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (data.ok) {
        setStatus({
          kind: 'ok',
          message: `Catalogue refreshed: ${data.channelCount} channels.`,
        });
      } else {
        setStatus({
          kind: 'err',
          message: `Refresh failed: ${data.error || `HTTP ${res.status}`}`,
        });
      }
    } catch (err) {
      setStatus({ kind: 'err', message: `Refresh error: ${err.message}` });
    } finally {
      setRefreshing(false);
    }
  }

  return (
    <main style={styles.main}>
      <div style={styles.card}>
        <header style={styles.header}>
          <h1 style={styles.h1}>Xtream admin</h1>
          <a href="/healthz" style={styles.link}>status →</a>
        </header>

        {settingsFilePath && (
          <p style={styles.hint}>
            Writing to <code style={styles.code}>{settingsFilePath}</code>
          </p>
        )}

        {loading ? (
          <p style={styles.hint}>Loading…</p>
        ) : (
          <form onSubmit={save}>
            <Section title="Xtream account">
              <Field label="Host (no trailing slash)">
                <input
                  style={styles.input}
                  value={form.xtream.host}
                  onChange={(e) => setXtream({ host: e.target.value })}
                  placeholder="http://line.example.com:80"
                  required
                />
              </Field>
              <Field label="Username">
                <input
                  style={styles.input}
                  value={form.xtream.username}
                  onChange={(e) => setXtream({ username: e.target.value })}
                  required
                />
              </Field>
              <Field label="Password">
                <input
                  style={styles.input}
                  type="password"
                  value={form.xtream.password}
                  onChange={(e) => setXtream({ password: e.target.value })}
                  required
                />
              </Field>
              <Field label="Output">
                <select
                  style={styles.input}
                  value={form.xtream.output}
                  onChange={(e) => setXtream({ output: e.target.value })}
                >
                  <option value="m3u8">m3u8 (HLS)</option>
                  <option value="ts">ts (MPEG-TS)</option>
                </select>
              </Field>
            </Section>

            <Section title="Residential proxy (optional)">
              <Field label="Proxy URL">
                <input
                  style={styles.input}
                  value={form.proxy.url}
                  onChange={(e) => setProxy({ url: e.target.value })}
                  placeholder="http://user:pass@proxy.example.com:8000"
                />
              </Field>
            </Section>

            <Section title="Stream security">
              <Field label="Stream secret (leave blank to auto-generate)">
                <input
                  style={styles.input}
                  value={form.streamSecret}
                  onChange={(e) => setForm((f) => ({ ...f, streamSecret: e.target.value }))}
                  placeholder="generated on first run if blank"
                />
              </Field>
              <Field label="Proxy bypass mode">
                <select
                  style={styles.input}
                  value={form.bypassMode}
                  onChange={(e) => setForm((f) => ({ ...f, bypassMode: e.target.value }))}
                >
                  <option value="auto">auto — manifests through proxy, CDN segments bypass</option>
                  <option value="off">off — everything through proxy</option>
                  <option value="always">always — only initial playlist through proxy</option>
                </select>
              </Field>
            </Section>

            <div style={styles.footer}>
              <button type="submit" disabled={saving} style={styles.saveBtn}>
                {saving ? 'Saving…' : 'Save settings'}
              </button>
              <button
                type="button"
                disabled={testing}
                onClick={doTestProxy}
                style={styles.secondaryBtn}
              >
                {testing ? 'Testing…' : 'Test proxy'}
              </button>
              <button
                type="button"
                disabled={refreshing}
                onClick={doRefresh}
                style={styles.secondaryBtn}
              >
                {refreshing ? 'Refreshing…' : 'Refresh catalogue'}
              </button>
            </div>
            {status && (
              <p
                style={{
                  ...styles.statusMsg,
                  color: status.kind === 'ok' ? '#2a7' : '#c33',
                }}
              >
                {status.message}
              </p>
            )}
          </form>
        )}
      </div>
    </main>
  );
}

function Section({ title, children }) {
  return (
    <fieldset style={styles.section}>
      <legend style={styles.legend}>{title}</legend>
      {children}
    </fieldset>
  );
}

function Field({ label, children }) {
  return (
    <label style={styles.fieldRow}>
      <span style={styles.fieldLabel}>{label}</span>
      {children}
    </label>
  );
}

const styles = {
  main: {
    minHeight: '100vh',
    background: '#111827',
    color: '#e5e7eb',
    fontFamily:
      'system-ui, -apple-system, Segoe UI, Roboto, sans-serif',
    padding: '2rem 1rem',
    display: 'flex',
    justifyContent: 'center',
  },
  card: {
    width: '100%',
    maxWidth: 640,
    background: '#1f2937',
    borderRadius: 12,
    padding: '1.5rem 1.75rem',
    boxShadow: '0 10px 30px rgba(0,0,0,0.3)',
  },
  header: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between' },
  h1: { margin: 0, fontSize: 24, fontWeight: 600 },
  link: { color: '#9ca3af', textDecoration: 'none', fontSize: 13 },
  hint: { color: '#9ca3af', fontSize: 13, margin: '0.25rem 0 1.25rem' },
  code: { background: '#111827', padding: '2px 6px', borderRadius: 4, fontSize: 12 },
  section: {
    border: '1px solid #374151',
    borderRadius: 8,
    padding: '0.75rem 1rem 1rem',
    margin: '0 0 1rem',
  },
  legend: { padding: '0 0.5rem', color: '#9ca3af', fontSize: 12, textTransform: 'uppercase', letterSpacing: 0.5 },
  fieldRow: { display: 'block', margin: '0.5rem 0' },
  fieldLabel: { display: 'block', fontSize: 13, color: '#d1d5db', marginBottom: 4 },
  input: {
    width: '100%',
    padding: '0.5rem 0.65rem',
    background: '#0f172a',
    color: '#e5e7eb',
    border: '1px solid #374151',
    borderRadius: 6,
    fontSize: 14,
    fontFamily: 'inherit',
    boxSizing: 'border-box',
  },
  footer: { display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, flexWrap: 'wrap' },
  saveBtn: {
    padding: '0.6rem 1.2rem',
    background: '#2563eb',
    color: 'white',
    border: 0,
    borderRadius: 6,
    fontSize: 14,
    fontWeight: 500,
    cursor: 'pointer',
  },
  secondaryBtn: {
    padding: '0.6rem 1rem',
    background: '#374151',
    color: '#e5e7eb',
    border: '1px solid #4b5563',
    borderRadius: 6,
    fontSize: 14,
    cursor: 'pointer',
  },
  statusMsg: { fontSize: 13, margin: '0.75rem 0 0' },
};
