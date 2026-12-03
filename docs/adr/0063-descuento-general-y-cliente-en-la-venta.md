# ADR 0063 — Descuento o recargo general, y cliente en cualquier venta

## Contexto

Los comercios cobran distinto según el medio de pago (por ejemplo, efectivo −10 % o tarjeta de crédito +15 %). También hacen descuentos a toda la compra («si supera los $100.000, 5 % menos»). Hasta ahora había que poner el descuento prenda por prenda, y el recargo no se podía cargar. Además piden que el ticket diga el nombre y el DNI del cliente, aunque la venta no sea fiada.

## Decisión

- **Un porcentaje para toda la venta**, de −50 % a +50 %, guardado en `sales.adjustment_percent`.
  - Se aplica al precio unitario de cada renglón, después del descuento propio del renglón. Se redondea al centavo con la mitad hacia arriba.
  - Así `sale_items.unit_price` sigue siendo lo que se cobró por unidad, y las devoluciones, los cambios y los reportes funcionan sin cambios.
  - `list_unit_price` guarda el precio de lista siempre que el precio cobrado sea distinto.
- **De dónde sale el porcentaje** (`adjustment_source`):
  - `payment`: el configurado por el comercio para el medio de pago (`tenants.payment_adjustments`, en Configuración). Solo vale con un único medio de pago. El servidor verifica que coincida con lo configurado; si no, responde 409 `sale_adjustment_changed`. Cualquier cajero puede aplicarlo, porque es una política del comercio.
  - `manual`: escrito en la caja para esa venta. Reemplaza al del medio de pago. Un descuento manual requiere el mismo permiso que los descuentos por renglón; un recargo manual, no.
  - La configuración la cambia quien tiene `pricing:manage`.
- **Cliente en cualquier venta**: `sales.customer_id`, con nombre y DNI copiados al momento de vender (`customer_*_snapshot`). Sigue siendo obligatorio en las ventas fiadas. Las ventas fiadas anteriores tomaron el cliente de su fiado.
- **Ticket**: muestra el cliente con su DNI, el subtotal y la línea «Descuento/Recargo N % (medio)».

## Consecuencias

- El carrito calcula el total con la misma regla que el servidor (`cartMath.ts`, con pruebas que comparan contra los mismos casos de la API).
- Con pago mixto o fiado no hay porcentaje automático; se puede poner a mano.

## Agregado: fiado en cambios y detalle en el historial

- Si el cliente debe la diferencia de un cambio, el cobro puede ser `onCredit`: una entrega opcional y el resto como fiado.
  - El fiado es del cliente elegido o, si no se elige, del cliente de la venta original.
  - Ese fiado queda atado al cambio (`receivables.exchange_id`), así una venta puede tener su fiado propio y los de sus cambios.
  - Las consultas que buscan «el fiado de la venta» miran solo el fiado propio (`exchange_id IS NULL`). Los créditos de devolución pasan a apuntar a la venta.
  - En la lista de fiados se marca «por cambio».
- En el historial de ventas, cada venta tiene «Ver detalle», que se abre en la misma fila: cliente, productos, descuento general, medios de pago y cada cambio o devolución (qué volvió, qué se llevó y cómo se saldó la diferencia).
