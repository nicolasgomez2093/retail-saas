# ADR 0074 — Detalle de los cobros en Caja

## Contexto

Caja mostraba un total por medio de pago y movimientos con textos genéricos («Diferencia de cambio en efectivo»). El comercio no podía saber de quién era un abono ni a qué venta correspondía una diferencia, y una transferencia por un cambio parecía faltar.

## Decisión

- Cada medio de pago, y Fiado, se despliega y muestra los cobros que forman su total: cliente, prendas, hora, quién lo registró y el acceso a la venta. `GET /cash-sessions/:id/entries` los trae al abrirlo, de a 100.
- Los movimientos de efectivo usan el mismo detalle, plegado: cada uno ocupa una línea (qué es, hora e importe) y se abre al tocarlo, para que la lista se lea de un vistazo.
- En un cambio se ve qué devolvió y qué se llevó.
- «Ver venta» abre Ventas con esa venta (`?venta=N`); una seña sin entregar lleva a Reservas (`?reservas=1`). No interrumpe un cambio a medio registrar.
- El alcance es el de la sesión: quien opera ve solo las propias.

## Consecuencias

- Sin migración: se arma con lo ya guardado y sirve para cajas cerradas.
- El efectivo del detalle no incluye retiros ni ingresos manuales, que no son cobros; están en los movimientos.
