import React, { useEffect, useState, type FormEvent } from 'react';
import { ApiError, request, type WorkspaceIdentity } from './api';
import { formatDate, translate, type Language } from './i18n';

export function CloudLogin({ language, onLanguage, onLogin }: {
  language: Language;
  onLanguage: (language: Language) => void;
  onLogin: (identity: WorkspaceIdentity) => void;
}) {
  const t = (phrase: Parameters<typeof translate>[1]) => translate(language, phrase);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const credentials = new FormData(form);
    setBusy(true);
    setError('');
    try {
      const identity = await request<WorkspaceIdentity>('/api/auth/login', {
        method: 'POST', body: JSON.stringify({ email: credentials.get('email'), password: credentials.get('password') }),
      });
      form.reset();
      onLogin(identity);
    } catch (reason) {
      setError(reason instanceof ApiError && reason.status === 401 ? t('邮箱或密码不正确。') : t('暂时无法登录，请重试。'));
    } finally { setBusy(false); }
  }

  return <main className="cloud-login">
    <section className="panel cloud-login-panel">
      <div className="cloud-login-header"><div className="brand-mark" aria-hidden="true">M</div><strong>MemoryDock</strong>
        <select aria-label={t('语言')} value={language} onChange={event => onLanguage(event.target.value as Language)}>
          <option value="en">English</option><option value="zh">中文</option>
        </select>
      </div>
      <h1>{t('登录云端工作区')}</h1>
      <form className="cloud-form" onSubmit={signIn}>
        <label className="field">{t('邮箱')}<input name="email" type="email" autoComplete="username" maxLength={254} required /></label>
        <label className="field">{t('密码')}<input name="password" type="password" autoComplete="current-password" maxLength={256} required /></label>
        {error && <p className="message error" role="alert">{error}</p>}
        <button className="button primary" type="submit" disabled={busy}>{busy ? t('正在登录…') : t('登录')}</button>
      </form>
    </section>
  </main>;
}

type Token = { id: string; name: string; prefix: string; createdAt: string; expiresAt: string | null; lastUsedAt: string | null };

export function ApiTokens({ language }: { language: Language }) {
  const t = (phrase: Parameters<typeof translate>[1]) => translate(language, phrase);
  const [tokens, setTokens] = useState<Token[] | null>(null);
  const [created, setCreated] = useState<(Token & { token: string }) | null>(null);
  const [target, setTarget] = useState<Token | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    void request<Token[]>('/api/tokens', { signal: controller.signal })
      .then(setTokens)
      .catch(reason => { if (!controller.signal.aborted) setError((reason as Error).message); });
    return () => controller.abort();
  }, []);

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const expires = fields.get('expires');
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await request<Token & { token: string }>('/api/tokens', {
        method: 'POST', body: JSON.stringify({ name: fields.get('name'), expiresAt: expires ? new Date(String(expires)).toISOString() : null }),
      });
      const { token, ...metadata } = result;
      setCreated({ token, ...metadata });
      setTokens(current => [metadata, ...(current ?? [])]);
      form.reset();
    } catch (reason) { setError((reason as Error).message); }
    finally { setBusy(false); }
  }

  async function revoke() {
    if (!target) return;
    setBusy(true);
    setError('');
    try {
      await request(`/api/tokens/${encodeURIComponent(target.id)}`, { method: 'DELETE' });
      setTokens(current => current?.filter(token => token.id !== target.id) ?? []);
      if (created?.id === target.id) setCreated(null);
      setTarget(null);
      setNotice(t('令牌已撤销。'));
    } catch (reason) { setError((reason as Error).message); }
    finally { setBusy(false); }
  }

  async function copy(value: string) {
    try { await navigator.clipboard.writeText(value); setError(''); setNotice(t('已复制到剪贴板。')); }
    catch { setError(t('复制失败，请检查浏览器的剪贴板权限。')); }
  }

  const command = `memorydock profile add cloud --url ${window.location.origin}`;
  return <section className="view-section cloud-tokens">
    <form className="panel token-form" onSubmit={create}>
      <label className="field">{t('设备名称')}<input name="name" maxLength={100} required /></label>
      <label className="field">{t('有效期（可选）')}<input name="expires" type="datetime-local" /></label>
      <button className="button primary" type="submit" disabled={busy || tokens === null || created !== null}>{t('创建令牌')}</button>
    </form>
    {(error || notice) && <p className={`message ${error ? 'error' : 'success'}`} role="status">{error || notice}</p>}
    {created && <article className="panel token-created">
      <h2>{t('复制新令牌')}</h2>
      <p>{t('令牌仅显示一次。运行下方命令，并在提示时粘贴令牌。')}</p>
      <div className="token-copy"><code data-testid="new-api-token">{created.token}</code><button className="button secondary" onClick={() => void copy(created.token)}>{t('复制令牌')}</button></div>
      <div className="token-copy"><code>{command}</code><button className="button secondary" onClick={() => void copy(command)}>{t('复制命令')}</button></div>
      <button className="button secondary" onClick={() => setCreated(null)}>{t('完成')}</button>
    </article>}
    <div className="panel token-list">
      <h2>{t('设备令牌')}</h2>
      {!tokens && !error && <p role="status">{t('正在更新…')}</p>}
      {tokens?.length === 0 && <p>{t('暂无设备令牌。')}</p>}
      {tokens?.map(token => <article className="token-row" key={token.id}>
        <div><h3>{token.name}</h3><code>{token.prefix}…</code></div>
        <dl><div><dt>{t('上次使用')}</dt><dd>{token.lastUsedAt ? formatDate(token.lastUsedAt, language) : t('从未使用')}</dd></div>
          <div><dt>{t('到期时间')}</dt><dd>{token.expiresAt ? formatDate(token.expiresAt, language) : t('永不过期')}</dd></div></dl>
        <button className="button danger-outline" disabled={busy} onClick={() => setTarget(token)} aria-label={`${t('撤销令牌')} ${token.name}`}>{t('撤销令牌')}</button>
      </article>)}
    </div>
    {target && <div className="modal-backdrop"><section className="confirm-modal" role="dialog" aria-modal="true" aria-labelledby="revoke-title">
      <h2 id="revoke-title">{t('确认撤销令牌？')}</h2><p>{target.name}</p>
      <div className="modal-actions"><button className="button secondary" disabled={busy} onClick={() => setTarget(null)}>{t('取消')}</button>
        <button className="button danger-button" disabled={busy} onClick={() => void revoke()}>{t('确认撤销')}</button></div>
    </section></div>}
  </section>;
}
