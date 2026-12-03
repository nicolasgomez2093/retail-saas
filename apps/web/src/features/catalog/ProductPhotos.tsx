import { useEffect, useId, useRef, useState, useSyncExternalStore, type ChangeEvent } from 'react';
import { api, type Product, type ProductPhoto } from '../../shared/api/client';
import './photos.css';

export const maxPhotos = 6;
const maxSourceBytes = 12 * 1024 * 1024;
const maxEdge = 1600;

/** Any picture the browser can open (camera, gallery, JPEG, PNG, WebP…) becomes a JPEG of at most 1600 px. */
export async function preparePhoto(file: File, longestEdge = maxEdge): Promise<Blob> {
  if (file.size > maxSourceBytes) throw new Error('Seleccioná una imagen de hasta 12 MiB.');
  if (file.type && !file.type.startsWith('image/')) throw new Error('Ese archivo no es una imagen.');
  const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' }).catch(() => {
    throw new Error('No pudimos abrir esa imagen. Probá con una foto JPEG o PNG.');
  });
  try {
    const scale = Math.min(1, longestEdge / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) throw new Error('No pudimos preparar la imagen.');
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((image) => image ? resolve(image) : reject(new Error('No pudimos preparar la imagen.')), 'image/jpeg', 0.93);
    });
  } finally {
    bitmap.close();
  }
}

const coarse = typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia('(pointer: coarse)') : null;
const subscribeCoarse = (change: () => void) => { coarse?.addEventListener('change', change); return () => coarse?.removeEventListener('change', change); };

/** «Sacar foto» opens the camera on phones and tablets; «Elegir fotos» takes files or the gallery. */
export function PhotoPickers({ disabled, room, onFiles, describedBy }: {
  disabled: boolean; room: number; onFiles: (files: File[]) => void; describedBy?: string;
}) {
  const touch = useSyncExternalStore(subscribeCoarse, () => Boolean(coarse?.matches), () => false);
  const take = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.currentTarget.files ?? []).slice(0, room);
    event.currentTarget.value = '';
    if (files.length) onFiles(files);
  };
  return <div className="photo-pickers">
    {touch && <label className={'photo-picker primary' + (disabled ? ' disabled' : '')}>
      <span aria-hidden="true">📷</span> Sacar foto
      <input type="file" accept="image/*" capture="environment" disabled={disabled} aria-describedby={describedBy} onChange={take} />
    </label>}
    <label className={'photo-picker' + (touch ? '' : ' primary') + (disabled ? ' disabled' : '')}>
      <span aria-hidden="true">🖼</span> {touch ? 'Elegir de la galería' : 'Elegir fotos'}
      <input type="file" accept="image/*" multiple={room > 1} disabled={disabled} aria-describedby={describedBy} onChange={take} />
    </label>
  </div>;
}

function PhotoImage({ product, photo, alt }: { product: Product; photo: ProductPhoto; alt: string }) {
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [attempt, setAttempt] = useState(0);
  return <>
    {state !== 'error' && <img key={attempt} src={api.productPhotoURL(product.id, photo.id)} alt={alt}
      width={photo.width} height={photo.height} onLoad={() => setState('ready')} onError={() => setState('error')} />}
    {state === 'loading' && <p role="status">Cargando foto…</p>}
    {state === 'error' && <div>
      <p role="alert">No pudimos mostrar la foto.</p>
      <button type="button" className="button-secondary" onClick={() => {
        setState('loading');
        setAttempt((current) => current + 1);
      }}>Reintentar foto</button>
    </div>}
  </>;
}

function PhotoDialog({ product, photo, alt, returnTo, onClose }: {
  product: Product; photo: ProductPhoto; alt: string; returnTo: HTMLButtonElement | null; onClose: () => void;
}) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    close.current?.focus();
    return () => {
      element?.close();
      if (returnTo?.isConnected && returnTo.getClientRects().length) returnTo.focus();
    };
  }, [returnTo]);

  return <dialog ref={dialog} className="catalog-photo-dialog" aria-labelledby={id} onCancel={(event) => {
    event.preventDefault();
    onClose();
  }}>
    <header>
      <h3 id={id}>{alt}</h3>
      <button ref={close} type="button" className="button-secondary" onClick={onClose}>Cerrar foto</button>
    </header>
    <PhotoImage product={product} photo={photo} alt={alt} />
  </dialog>;
}

export function ProductPhotos({ product, images, canManage, active, onChanged }: {
  product: Product;
  images: ProductPhoto[];
  canManage: boolean;
  active: boolean;
  onChanged: (images: ProductPhoto[]) => void;
}) {
  const [selectedId, setSelectedId] = useState('');
  const [expandedId, setExpandedId] = useState('');
  const opener = useRef<HTMLButtonElement>(null);
  const removeButton = useRef<HTMLButtonElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);
  const photoHelp = useId();
  const selected = images.find((image) => image.id === selectedId) ?? images.find((image) => image.primary) ?? images[0];
  const expanded = images.find((image) => image.id === expandedId);
  const description = (photo: ProductPhoto) => 'Foto ' + (images.indexOf(photo) + 1) + ' de ' + product.name;
  useEffect(() => { if (!active) setExpandedId(''); }, [active]);
  const [busy, setBusy] = useState(false);
  const [pendingRemoval, setPendingRemoval] = useState('');
  useEffect(() => { if (active && pendingRemoval) confirmButton.current?.focus(); }, [active, pendingRemoval]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  async function perform(change: () => Promise<{ images: ProductPhoto[] }>, message: string) {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await change();
      onChanged(result.images);
      setPendingRemoval('');
      setNotice(message);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'No pudimos actualizar las fotos.');
    } finally {
      setBusy(false);
    }
  }

  function upload(files: File[]) {
    void perform(async () => {
      let result: { images: ProductPhoto[] } = { images };
      for (const file of files) result = await api.uploadProductPhoto(product.id, await preparePhoto(file));
      return result;
    }, files.length === 1 ? 'Foto agregada.' : files.length + ' fotos agregadas.');
  }

  return (
    <section className="catalog-photos" aria-label="Fotos del producto">
      <h3>Fotos</h3>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {selected ? <div className="photo-gallery">
        <div className="catalog-photo-stage">
          <PhotoImage key={selected.id} product={product} photo={selected} alt={description(selected)} />
        </div>
        <div className="catalog-photo-controls">
          <p>{selected.primary ? 'Foto principal' : 'Foto adicional'}</p>
          {images.length > 1 && <ul className="catalog-photo-thumbnails" aria-label="Miniaturas">
            {images.map((photo, index) => <li key={photo.id}>
              <button type="button" className="button-secondary" aria-pressed={selected.id === photo.id}
                aria-label={'Ver foto ' + (index + 1) + (photo.primary ? ', principal' : '')} onClick={() => {
                  setSelectedId(photo.id);
                  setPendingRemoval('');
                }}>
                <img src={api.productPhotoURL(product.id, photo.id)} alt="" loading="lazy" />
              </button>
            </li>)}
          </ul>}
          <button type="button" className="button-secondary" aria-haspopup="dialog" onClick={(event) => {
            opener.current = event.currentTarget;
            setExpandedId(selected.id);
          }}>Ampliar foto</button>
          {canManage && <div className="actions">
            {pendingRemoval === selected.id ? <>
              <button ref={confirmButton} type="button" disabled={busy} onClick={() => void perform(
                () => api.deleteProductPhoto(product.id, selected.id), 'Foto quitada.',
              )}>Confirmar quitar</button>
              <button type="button" className="button-secondary" disabled={busy} onClick={() => {
                setPendingRemoval('');
                requestAnimationFrame(() => {
                  if (document.activeElement === document.body) removeButton.current?.focus();
                });
              }}>Cancelar</button>
            </> : <>
              {!selected.primary && <button type="button" className="button-secondary" disabled={busy} onClick={() => void perform(
                () => api.markProductPhotoPrimary(product.id, selected.id), 'Foto principal actualizada.',
              )}>Hacer principal</button>}
              <button type="button" ref={removeButton} className="button-secondary" disabled={busy}
                onClick={() => setPendingRemoval(selected.id)}>Quitar foto</button>
            </>}
          </div>}
        </div>
      </div> : <p>Todavía no hay fotos de este producto.</p>}
      {active && expanded && <PhotoDialog product={product} photo={expanded} alt={description(expanded)}
        returnTo={opener.current} onClose={() => setExpandedId('')} />}
      {canManage && (images.length < maxPhotos ? (
        <div className="photo-upload" role="group" aria-label="Agregar fotos al producto">
          <PhotoPickers disabled={busy} room={maxPhotos - images.length} onFiles={upload} describedBy={photoHelp} />
          <small id={photoHelp}>{busy ? 'Subiendo…' : 'Hasta ' + maxPhotos + ' fotos por producto. La primera es la principal.'}</small>
        </div>
      ) : <p>Este producto ya tiene {maxPhotos} fotos.</p>)}
    </section>
  );
}
