import { useEffect, useState, type FormEvent } from 'react';
import { api, ApiError, type AIKeySettings as Settings, type AIProvider } from '../../shared/api/client';
import './ai-key.css';

const providers: { id: AIProvider; name: string; detail: string; where: string; whereLabel: string }[] = [
  { id: 'gemini', name: 'Gemini (Google)', detail: 'Tiene plan gratis con límite diario. Alcanza para un comercio chico.',
    where: 'https://aistudio.google.com/apikey', whereLabel: 'Sacá la clave en Google AI Studio' },
  { id: 'anthropic', name: 'Claude (Anthropic)', detail: 'Se paga por uso: unos centavos de dólar por factura. Lee mejor las fotos difíciles.',
    where: 'https://console.anthropic.com/settings/keys', whereLabel: 'Sacá la clave en la consola de Anthropic' },
];

const providerName = (id: string) => providers.find((item) => item.id === id)?.name ?? id;

/** The commerce's own AI key to read supplier invoices (photo or PDF). Only whoever administers the commerce sees it. */
export function AIKeySettings() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [hidden, setHidden] = useState(false);
  const [provider, setProvider] = useState<AIProvider>('gemini');
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    let current = true;
    void api.aiKey().then((data) => {
      if (!current) return;
      setSettings(data);
      if (data.provider) setProvider(data.provider);
    }).catch((cause) => {
      if (!current) return;
      if (cause instanceof ApiError && cause.status === 403) setHidden(true);
      else setError('No pudimos leer el ajuste de lectura de facturas.');
    });
    return () => { current = false; };
  }, []);

  async function save(event: FormEvent) {
    event.preventDefault();
    if (busy || !key.trim()) return;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const saved = await api.saveAIKey(provider, key.trim());
      setSettings(saved);
      setKey('');
      setMessage('Clave comprobada y guardada. Ya podés cargar pedidos desde una foto o un PDF de la factura.');
    } catch (cause) {
      setError(cause instanceof ApiError && cause.code === 'ai_key_unchecked' ? 'No pudimos comprobar la clave con el proveedor; probá de nuevo en un rato.'
        : cause instanceof ApiError && cause.code === 'ai_key_storage_off' ? 'El servidor todavía no puede guardar claves (falta configurar el cifrado). Avisale a soporte.'
          : cause instanceof Error ? cause.message : 'No pudimos guardar la clave.');
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (busy) return;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      setSettings(await api.removeAIKey());
      setMessage('Quitamos la clave del comercio.');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'No pudimos quitar la clave.');
    } finally {
      setBusy(false);
    }
  }

  if (hidden) return null;
  const chosen = providers.find((item) => item.id === provider)!;
  const updated = settings?.updatedAt ? new Date(settings.updatedAt).toLocaleDateString('es-AR') : '';

  return <section className="label-settings-card ai-key-card" aria-labelledby="ai-key-title">
    <h3 id="ai-key-title">Lectura de facturas con IA</h3>
    <p className="ai-key-intro">Con una clave de IA, en <b>Compras → Nuevo pedido</b> le sacás una foto a la factura o subís el PDF, y el pedido se arma solo: los productos que no tengas se crean al confirmar.</p>
    {settings && <p className={'ai-key-state' + (settings.configured || settings.serverKey ? ' on' : '')} role="status">
      {settings.configured ? <>Activada con <b>{providerName(settings.provider)}</b>: clave terminada en <b>…{settings.hint}</b>{updated && <> · cargada el {updated}</>}.</>
        : settings.serverKey ? <>Activada con la clave del sistema. Si cargás una propia, se usa la tuya.</>
          : <>Apagada: cargá una clave para activarla.</>}
    </p>}
    {settings && !settings.canStore ? <p className="ai-key-warn">El servidor todavía no puede guardar claves (falta configurar el cifrado). Avisale a soporte.</p>
      : settings && <form className="ai-key-form" onSubmit={(event) => void save(event)}>
        <fieldset disabled={busy}>
          <legend>Proveedor</legend>
          {providers.map((item) => <label key={item.id} className="ai-key-provider">
            <input type="radio" name="ai-provider" value={item.id} checked={provider === item.id} onChange={() => setProvider(item.id)} />
            <span><b>{item.name}</b><small>{item.detail}</small></span>
          </label>)}
        </fieldset>
        {provider === 'gemini' && <p className="ai-key-note">Ojo: en el plan gratis de Gemini, Google puede usar el contenido que se envía (las facturas) para mejorar sus productos. Si activás la facturación en Google, deja de hacerlo.</p>}
        <label className="ai-key-input">{settings.configured ? 'Reemplazar por una clave nueva' : 'Clave'}
          <input type="password" autoComplete="off" spellCheck={false} value={key} maxLength={512} disabled={busy}
            placeholder={provider === 'gemini' ? 'AIza…' : 'sk-ant-…'} onChange={(event) => setKey(event.target.value)} />
        </label>
        <p className="ai-key-help"><a href={chosen.where} target="_blank" rel="noreferrer noopener">{chosen.whereLabel} ↗</a>. La clave se guarda cifrada y nadie puede volver a verla.</p>
        <div className="ai-key-actions">
          <button type="submit" disabled={busy || !key.trim()}>{busy ? 'Comprobando…' : 'Comprobar y guardar'}</button>
          {settings.configured && <button type="button" className="button-secondary" disabled={busy} onClick={() => void remove()}>Quitar clave</button>}
        </div>
      </form>}
    {message && <p role="status">{message}</p>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
