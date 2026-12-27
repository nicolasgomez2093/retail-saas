# ADR 0073 — Pagos por proveedor

## Contexto

Los pagos se registraban pedido por pedido (ADR 0059). En la práctica el dueño debe varias compras y entrega un solo cheque, o varios a 30, 60 y 90 días, por el total. A veces acuerda un descuento, paga compras de más de una sucursal o deja plata a cuenta.

## Decisión

- **El pago es del proveedor** (`supplier_payments`), con uno o varios medios (`supplier_payment_tenders`). Lo que cubre de cada compra queda en `purchase_order_payments`, así el saldo de un pedido se sigue calculando en un solo lugar.
- **Reparto:** descuento, saldo a favor usado y cada medio, en ese orden, sobre las compras elegidas, de la más vieja a la más nueva. La pantalla lo muestra antes de guardar. Se manda el saldo visto de cada compra: si cambió, se rechaza en lugar de repartir distinto.
- **Sucursales:** se puede pagar una o todas. Cada persona ve y paga solo las compras de sus sucursales. Un pago que cubre otras lo anula solo quien accede a todas.
- **Descuento:** cancela deuda, pero no cuenta como plata pagada. No cambia el costo de la mercadería, porque parte puede estar vendida.
- **Saldo a favor:** es del proveedor, no de una sucursal. Sale de lo que se paga de más (hay que confirmarlo), de anticipos sin compras y de pedidos que terminaron costando menos que lo pagado. Un descuento nunca genera saldo a favor.
- **Anulación:** del pago entero o de un solo medio, por ejemplo un cheque rechazado. Se rechaza si el saldo a favor que dejó ya se usó. Las partes no se anulan desde el pedido.
- **Sin recibir y sin total:** los pedidos sin recibir aparecen sin elegir. Los que no tienen total no entran en el reparto.
- **Migración 065.** Los pagos anteriores quedan como están y aparecen en el mismo historial. Se puede seguir pagando un pedido solo.

## Consecuencias

- Reemplaza lo dicho en el ADR 0059 sobre el saldo a favor: ahora se puede usar en otras compras, aunque no se aplica solo.
- Los pagos siguen sin mover la caja.
