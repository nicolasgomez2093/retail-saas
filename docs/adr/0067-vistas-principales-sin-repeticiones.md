# ADR 0067 — Vistas principales sin funciones repetidas

## Contexto

Al revisar Inicio, Productos, Inventario, Caja y Vender a 1366 × 640 px aparecieron controles y datos repetidos:

- **Inicio**:
  - una barra de «Accesos rápidos» con los mismos destinos del menú lateral;
  - la tarjeta «Stock bajo o agotado», que repetía el aviso de «Requiere atención»;
  - una tarjeta «Productos por preparar» sin dato, solo con un enlace.
- **Encabezado**: «Ir a vender» en casi todas las pantallas, aunque «Vender» está siempre en el menú.
- **Productos y Existencias**: un botón «Activar escáner» aparte del buscador, cuando Vender ya reconoce el código en el buscador único.
- **Productos**: una columna Estado que decía «Producto activo» en cada fila.
- **Existencias**:
  - cinco contadores técnicos («Variantes con vendible», «Variantes sin saldo»…);
  - «Disponible» en cada fila;
  - un botón naranja «+ Cargar costo» en cada variante, además del botón «Cargar costo» de cada producto y el aviso de arriba.
- **Vender**:
  - el texto «Consultá talles y colores» junto al botón «Ver variantes»;
  - la caja y la ubicación con su código entre paréntesis.

## Decisión

- **Inicio**:
  - dos tarjetas, «Ventas de hoy» y «Cobrado hoy»;
  - sin barra de accesos rápidos.
  - Siguen «+ Nueva venta», Últimas ventas, Caja y Requiere atención.
- **Encabezado**: «Ir a vender» solo en Caja, donde abrir la caja lleva a vender.
- **Buscadores de Productos y Existencias**:
  - se llaman «Buscar» y aceptan nombre, SKU o código de barras.
  - Un código de 8 o más dígitos abre el producto (Productos) o el stock de esa variante (Existencias).
  - Si no se encuentra, se busca como texto.
  - Sale el botón de escáner.
- **Productos**: sin columna Estado. Solo los inactivos llevan la marca «Inactivo» junto al nombre.
- **Existencias**:
  - contadores «Productos con stock», «Variantes agotadas» y «Bajo el mínimo»;
  - el estado se muestra solo si es Agotado, Stock bajo, Inactiva o Sin dato.
  - La variante sin costo muestra «Sin costo» con el mismo lápiz que las demás. «Cargar costo» del producto carga todas juntas.
- **Vender**:
  - sin el texto de ayuda repetido;
  - caja y ubicación solo con su nombre.

## Consecuencias

- La verificación se hizo con Chrome por CDP:
  - escanear 2243500000000017 en Productos abrió «Campera de Jean», y en Existencias, el detalle de esa variante;
  - buscar «Camisa» siguió filtrando por texto.
- Auditoría de superposiciones en las cinco vistas a 390, 768, 1024 y 1440 px: sin problemas nuevos. El único aviso viene de «Reservas» plegado en Vender, que no se ve.
