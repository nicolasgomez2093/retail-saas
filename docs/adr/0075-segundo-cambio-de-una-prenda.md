# ADR 0075 — Segundo cambio de una prenda

## Contexto

Una clienta o un cliente vuelve con una prenda que se llevó en un cambio. El historial buscaba solo entre lo vendido y no encontraba la venta, y la pantalla de «Cambio o devolución» ofrecía solo las prendas de la venta original, ya devueltas. El modelo (ADR 0041 a 0045) admite encadenar cambios, pero la operación completa (ADR 0055) no recibía de qué cambio venía la prenda.

## Decisión

- La búsqueda del historial (nombre, SKU, código de barras) incluye lo entregado en los cambios de la venta, y el resultado muestra qué se llevó en ellos.
- `POST /sales/{id}/return-operations` y su vista previa aceptan `sourceExchangeId`. Lo que vuelve se valúa al precio con que se entregó en ese cambio, y el reintegro puede usar los cobros de la cadena.
- La pantalla lista juntas las prendas de la venta y las de sus cambios, con la fecha del cambio en que se entregaron.
- Cada operación recibe prendas de un solo origen. Si vuelve algo de la compra y algo de un cambio, son dos operaciones.
- En el buscador, un número con cero adelante es un SKU y no un número de venta.

## Consecuencias

- Sin migración: sirve para los cambios ya registrados.
- Si la diferencia del cambio anterior quedó fiada, no se reintegra lo que no se cobró: la pantalla pide un reemplazo de igual o mayor valor, o un cambio directo.
