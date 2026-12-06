# ADR 0065 — Paneles con identidad propia, escala tipográfica y tablas en 1024 px

## Contexto

Al pasar de una sección a otra, a veces quedaba a la vista la pantalla anterior. Un recorrido automático de todos los pares de secciones mostró que React avisaba «Encountered two children with the same key»: Existencias, Movimientos y Configuración se montaban como hermanos con la misma clave (`tenantId:userId`). Con claves repetidas, React puede conservar o descartar el hijo equivocado.

La misma revisión encontró tamaños de título dispares entre pantallas y tablas que no entraban a 1024 px:

- En Compras, Proveedores, Historial de ventas y Reportes el título de la sección (`.pu-head h2`) medía 30 px, igual que el título de la página.
- Varios h3 usaban el tamaño por defecto del navegador (16,4 px).
- En Productos, el estado tapaba el botón «Ver variantes».
- En Existencias se pisaban costo, estado y detalle.
- En Fiados, la columna Venta quedaba de una letra de ancho, porque `overflow-wrap: anywhere` en una tabla de ancho automático deja que el navegador la achique a un carácter.

## Decisión

- **Claves distintas por componente** en `App.tsx`: `existences:`, `movements:` y `configuration:` delante de `tenantId:userId`. Siguen reiniciándose al cambiar de usuario o de comercio.
- **Escala tipográfica del área de trabajo**:
  - título de página (h1): 30 px, 26 px en celular;
  - título de sección (h2): 21 px;
  - título de panel o tarjeta (h3): 18 px.
  - Existencias, Movimientos, Ajustes y Conteos ya no achican el encabezado en celular (antes 21,6 px): usan el mismo que las demás pantallas.
  - El h3 base se fija con `:where(.commercial-shell .workspace) h3`, de especificidad cero, así que no pisa los títulos que ya tienen estilo propio.
- **Tablas entre 650 y 1000 px de contenedor**:
  - Productos reparte de nuevo los anchos de columna.
  - Existencias reduce el relleno, da más ancho a costo, estado y detalle, y deja que los encabezados ocupen dos renglones.
  - Fiados corta palabras solo en los espacios y usa 8 px de relleno entre 641 y 900 px.
- **Etiquetas**: se agrega el formato 55 × 40 mm, el rollo que usa el primer cliente con la X-Printer XP-470B.

## Consecuencias

- No hay pruebas automáticas de layout en el repo. La verificación se hizo con Chrome por CDP:
  - todos los pares de secciones, a velocidad normal, con clics rápidos y con 300 ms de latencia;
  - desbordes, superposiciones y scroll en 22 pantallas a 390, 768, 1024 y 1440 px.
- Los títulos nuevos deben usar h2 para la sección y h3 para paneles, sin fijar otro tamaño.

## Agregado: verificación contra la versión anterior y carrito

- **Verificación**: con los builds de producción de 7a3ed8e (antes) y 9367093 (después), sobre una copia de la base, se recorrieron los 506 pares de secciones con clics rápidos.
  - Antes: 500 pares mostraban además los paneles de Existencias y Movimientos.
  - Después: ninguno.
- **Carrito**:
  - Las filas cambian a dos renglones según el ancho del **carrito**, con `container: pos-cart`, y no según el de la pantalla. Antes se usaba `@media (max-width: 560px)`, y a 1024 px el carrito mide unos 400 px y dejaba una letra del nombre.
  - El nombre ocupa hasta dos líneas.
  - El campo de descuento por línea recupera su separación de 8 px, porque las reglas generales de `.app-shell` le ganaban, y no muestra flechas.
- **Dependencias de desarrollo**: `cross-spawn` 7.1.2 (alerta crítica de Dependabot, solo Windows) y `minimatch` 11.0.10. `npm audit` queda en cero.

## Agregado: carrito en notebooks y búsqueda única en Vender

- **Carrito en notebooks de 14"** (1280–1366 × 600–640 px): el carrito tiene altura máxima, que sigue siendo necesaria para que Total e «Ir a cobrar» queden siempre a la vista. Pero las filas en dos renglones se activaban hasta 540 px de carrito: medían 97 px y entraban 3 productos.
  - Las dos líneas quedan solo para carritos de hasta 440 px (1024 px de pantalla o menos). A 480–560 px cada producto ocupa un renglón de 57–70 px.
  - La cabecera del carrito baja de 20 a 12 px de relleno vertical.
  - Resultado a 1366 × 640: 4 de 5 productos visibles sin scroll, antes 3.
- **Sin botón «Escanear»**: la búsqueda de Vender ya reconoce la lectora sola, porque detecta la escritura rápida terminada en Enter. Si no encuentra productos y el texto es un código, también lo busca como código de barras. El modo manual sobraba y confundía, así que se quita. La barra queda con el campo y «Buscar», también en celular.

## Agregado: cobro más compacto

En una notebook de 1366 × 640 px, el paso de cobro con efectivo medía 590 px de contenido para 488 px visibles. Con cliente, fiado o pago mixto pasaba de 640 a 880 px.

- «Total a cobrar» ya está fijo en el pie del carrito. Dentro del panel solo se repite si hay una seña aplicada, para explicarla.
- Los medios de pago pasan de 74 a 56 px de alto, con el ícono más chico.
- «Descuento o recargo a toda la venta» queda en un renglón cuando no hay ajuste. El texto que solo repetía la opción ya no se muestra.
- Fiado: los cinco campos del anticipo quedan plegados detrás de «+ Registrar un anticipo (opcional)». Se abren solos si hay importes cargados o un error en ellos.
- Buscador de clientes dentro del carrito: sin caja dentro de otra caja, con «Buscar clientes» al lado del campo.
- Pago mixto: cada campo se rotula con el medio («Efectivo», «QR»), porque el grupo ya se llama «Importes por medio de pago».

Resultado a 1366 × 640:

| Caso | Antes (px) | Después (px) |
|---|---|---|
| Efectivo | 590 | 457, sin scroll |
| Transferencia | — | 380 |
| Cliente | 688 | 592 |
| Pago mixto | 644 | 625 |
| Fiado | 881 | 574 |

La auditoría de superposiciones del cobro da cero a 390, 768, 1024 y 1440 px.
