# ADR 0072 — Más vendidos por talle y color, «Pocas unidades» y una sola barra de filtros

## Contexto

El comercio pidió tres cosas:
- ver qué se vende más por talle y color, para saber qué reponer;
- filtrar productos e inventario por stock bajo, sin avisos en Inicio;
- que los filtros de todas las secciones fueran como los de Productos: chicos, que se apliquen solos al elegir y con los botones en un lugar claro.

## Decisión

- **Reportes › Más vendidos** (`GET /api/v1/reports/best-sellers`).
  - Cuenta las unidades que se llevaron los clientes en el período: lo vendido y lo entregado en cambios, menos las devoluciones. Reusa `commercialLines`, la misma base que la actividad del reporte de Ventas.
  - Muestra hasta 30 productos. Cada uno trae todas sus variantes activas, aunque no se hayan vendido, y lo vendible hoy en la sucursal.
  - También da las unidades por talle y por color de todos los productos.
  - La pantalla marca «reponer» en los talles o colores que se venden y tienen 3 unidades o menos.
- **«Pocas unidades»** significa algún talle o color con 1 a 3 unidades vendibles:
  - en Productos, con `stock=low` (necesita `store_id`);
  - en Inventario, con `saldo=few`.
  - Lo que no tiene stock queda en «Sin stock». No hay aviso en Inicio.
- **Productos** suma filtros por fecha de carga (`created_from`/`created_to`, en la zona horaria del comercio) y el orden `sort=newest`. La fecha de carga no se muestra en cada fila.
- **Una sola barra de filtros** (`shared/ui/FilterBar.tsx` y `filter-bar.css`).
  - Arriba va el buscador, que se aplica con Enter o con «Buscar» (en las búsquedas que ya eran en vivo sigue en vivo).
  - Abajo van botones para las opciones cortas, como estado, período o stock, y listas compactas con el rótulo adentro.
  - Las fechas van en una cajita con su rótulo.
  - Cada elección se aplica al instante. «Quitar filtros» aparece solo si hay alguno puesto.
  - La usan Productos; Inventario (existencias, movimientos, conteos y mínimos); Historial de ventas; Compras; Proveedores; Fiados; Reportes, con los períodos de Vendedores incluidos; y Tienda online.
  - Los estilos usan `.fb.fb` para pesar más que los estilos genéricos de formularios de cada sección.
- Otros cambios pedidos el mismo día:
  - el carrito de Vender crece hacia abajo, sin scroll propio;
  - «Preparar sucursal» arranca cerrado;
  - se quitaron los textos «Vendible = …» en Existencias, la explicación de Vendedores en Configuración y el aviso del plan gratis de Gemini.

## Verificación

- Pruebas con base:
  - `stock=in/out/low`, fechas y orden en Productos;
  - `saldo=few` en Existencias;
  - Más vendidos, con devoluciones descontadas, stock y talles, y un producto sin ventas que no entra al ranking.
- Pruebas web de `catalogQuery` (stock, fechas y orden).
- Recorrido con Chrome por CDP de cada sección con la barra nueva, los botones de Inventario y Más vendidos.
