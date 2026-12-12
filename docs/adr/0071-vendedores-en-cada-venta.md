# ADR 0071 — Vendedor en cada venta

## Contexto

En los locales atienden varios vendedores y los dueños quieren saber cuánto vendió cada uno por semana, quincena o mes, para pagar comisiones. Hoy cada venta guarda el usuario logueado (`created_by`). Pero la compu del local queda abierta con un solo usuario: dar un usuario a cada vendedor obligaría a cerrar e iniciar sesión todo el tiempo, y alguien terminaría vendiendo con la sesión de otro.

## Decisión

- **Vendedores ≠ usuarios.** Tabla `sellers` (migración 055): un nombre (hasta 40 caracteres, sin repetirse sin importar mayúsculas), activo o inactivo, máximo 30 activos. No tienen correo ni contraseña.
  - Los administra quien tiene `users:manage_tenant` (el dueño), en **Configuración → Vendedores**.
  - Cualquier usuario activo puede leerlos, porque Vender los muestra.
- **Cada venta dice quién la hizo.**
  - `sales.seller_id` + `seller_name_snapshot`: el ticket y el historial conservan el nombre del día aunque después se cambie.
  - Mientras el comercio tenga vendedores activos, `sellerId` es obligatorio (422 `sale_seller_required`). Uno inactivo o de otro comercio da 409 `sale_seller_unavailable`.
  - Un comercio sin vendedores vende igual que antes.
- **Carrito simple.**
  - Al pie del carrito, arriba del total: «Vendedor» y un botón grande por persona.
  - «Ir a cobrar» se habilita recién al tocar uno. El aviso dice «Tocá el nombre de quien hizo la venta.».
  - **Se elige de nuevo en cada venta.** No queda fijo el anterior, porque la comisión es plata: si quedara seleccionado, la venta de otro se anotaría sin que nadie lo note.
  - La lista se vuelve a leer al volver a la pestaña.
- El **ticket** dice «Vendedor: Juan». El **historial** lo muestra en cada venta y filtra por vendedor (`seller_id`).
- Las ventas anteriores quedan sin vendedor.

## Comisiones (etapa 2)

Reglas confirmadas por el comercio el 11/12/2026. Reemplazan las primeras: el fiado ahora cuenta al cobrarse, no al vender.

- **Base:** el **precio del ticket**, con descuentos y con el recargo de la tarjeta, porque los ajustes ya están dentro del precio unitario.
- **Fiado:** se comisiona **cuando el cliente paga**, cada cobro en su fecha, también los cobros parciales. La venta suma solo lo cobrado en caja.
- **Devoluciones y cambios:** se descuentan **el día en que se hacen**, del vendedor de la venta original.
  - Una devolución resta el valor devuelto. No resta la parte que solo canceló deuda fiada sin cobrar, porque esa nunca se comisionó.
  - Un cambio suma lo entregado, menos lo que quedó fiado.
  - Si se cambia por algo del mismo valor, la comisión no cambia.
- **Porcentaje:** uno general en `tenants.seller_commission_percent`. Cada vendedor puede tener el suyo en `sellers.commission_percent`; vacío usa el general. Va de 0 a 100, con hasta dos decimales.
- **Cálculo:** al consultar, sobre los datos que ya existen (ventas, cobros de fiado, devoluciones, cambios), sin duplicarlos. La suma se hace en SQL para no pasar el dinero por números de punto flotante.
- **Pagos (`seller_settlements`, migración 056):**
  - «Marcar como pagada» guarda la base, el porcentaje y la comisión tal como dan ese día.
  - No se pueden registrar dos pagos que se superpongan para el mismo vendedor (409 `seller_period_settled`).
  - Un pago se puede anular.
  - Si después del pago se cobra un fiado o hay una devolución de esos días, la pantalla muestra la diferencia.
- **Resumen para el vendedor:** una hoja con cada movimiento (fecha, venta, venta/cobro/devolución/cambio, importe), los totales y las reglas.
  - Se imprime o se guarda como PDF desde el navegador.
  - También se descarga como CSV.
- **Dónde:** Reportes › Vendedores, solo para quien administra el comercio (`users:manage_tenant`).
  - Períodos: esta semana y la pasada (de lunes a domingo), 1.ª y 2.ª quincena, este mes, el mes pasado u otras fechas.
  - El porcentaje se configura en Configuración › Vendedores.

## Consecuencias

- La prueba `TestSaleCustomerAndCartAdjustment/Vendedores` cubre:
  - permisos;
  - nombres repetidos;
  - aislamiento entre comercios;
  - venta sin vendedor, con uno inactivo o ajeno;
  - reintento idempotente;
  - el nombre del día en el ticket y el filtro del historial;
  - volver a vender sin vendedor cuando no quedan activos.
- Se verificó con Chrome por CDP sobre la base local:
  - se cargaron vendedores desde Configuración;
  - el carrito bloquea «Ir a cobrar» sin vendedor;
  - la venta con Juan se registró, el selector se limpió y el ticket muestra «Vendedor: Juan».
- Etapa 2 (comisiones): la misma prueba suma 500 pagados, una venta fiada de 500 con un cobro de 200 y una devolución de 500. Juan da 700 de base, 10 % → 70,00; Ana, con su 5 % propio, 25,00. También cubre:
  - el CSV;
  - el pago, el pago superpuesto (409) y su anulación;
  - los permisos del encargado (403).
- Se verificó con Chrome por CDP:
  - el porcentaje general y el propio;
  - el reporte de la semana;
  - el resumen en PDF;
  - «Marcar como pagada».

