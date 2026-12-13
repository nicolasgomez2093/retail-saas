import type { Seller } from '../../shared/api/client';

/** «¿Quién vendió?»: one big button per active seller, at the foot of the cart. Chosen again for every sale. */
export function SellerPicker({ sellers, value, onChange, disabled, missing, noteId }: {
  sellers: Seller[]; value: string; onChange: (id: string) => void; disabled: boolean; missing: boolean; noteId?: string;
}) {
  return <fieldset className={'pos-seller' + (missing ? ' missing' : '')} aria-describedby={missing ? noteId : undefined}>
    <legend>¿Quién vendió?</legend>
    <div className="pos-seller-options">
      {sellers.map((seller) => <button key={seller.id} type="button" className="pos-seller-option" aria-pressed={value === seller.id}
        disabled={disabled} onClick={() => onChange(value === seller.id ? '' : seller.id)}>
        {value === seller.id && <span aria-hidden="true">✓ </span>}{seller.name}
      </button>)}
    </div>
  </fieldset>;
}
