# ADR 0076 — Saldo a favor de clientes

## Contexto

Cuando un cambio o una devolución dejaba plata a favor del cliente, solo se podía reintegrar (ADR 0055: «sin saldo a favor»). El comercio quiere guardarla para una compra futura, como el fiado pero al revés, y también regalar saldo (un sorteo, una atención).

## Decisión

- `customer_credit_movements` (migración 066) es un libro inmutable; el saldo es la suma de sus movimientos y nunca queda negativo. Usarlo toma el bloqueo del cliente, así dos cajas no gastan el mismo saldo.
- `store_credit` es un medio más. En un reintegro **deja** saldo, al cliente elegido o al de la venta; en una venta o en el pago de un fiado lo **usa**, entero o en parte.
- No mueve efectivo. La caja lo muestra en una línea aparte (usado menos dejado) y el reporte de cobros lo excluye: esa plata ya se contó cuando se cobró.
- Lo pagado con saldo no se puede reintegrar en dinero: vuelve como saldo. Con fiado impago en la venta no se deja saldo: primero se descuenta la deuda.
- A mano solo lo da o lo quita quien tiene `sales:edit` (dueño), con motivo obligatorio y clave de idempotencia.
- Anular una venta devuelve el saldo que usó y retira el que dejó; si ya se gastó, no se puede anular. Una venta pagada con saldo no cambia de cliente.
- También paga la diferencia de un cambio, entera o junto con otro medio o fiado. Lo usa el cliente elegido o el de la venta. No se admite para señas.
- Una venta que usa saldo y otro medio es un pago mixto: no lleva el descuento o recargo por medio de pago. El descuento a mano queda siempre disponible y es opcional.

## Consecuencias

- El saldo es de la sucursal del cliente, porque los clientes lo son. No vence.
- El saldo regalado baja el efectivo cobrado pero no el total vendido: el reporte de ventas cuenta la venta completa.
