# ADR 0066 — Carga de producto sin funciones repetidas

## Contexto

«Crear producto» es el único camino para dar de alta productos, pero dentro del formulario varias cosas estaban dos o tres veces:

- **Precio**: había un precio general, que ya se aplicaba solo a las variantes sin precio propio, más el botón «Usar precio general en todas» y el ↺ de cada fila.
- **Cantidad**: un campo «Cant.» más «Aplicar cantidad a todas».
- **Tabla**: casillas por fila que solo servían para esos botones y para quitar filas, que ya tienen su ✕.
- **Resumen**: el panel lateral, el diálogo «Revisá antes de guardar» y la pantalla final mostraban los mismos datos. Guardar llevaba dos pasos: «Revisar y guardar» y después elegir cómo guardar.
- **Encabezado**: la miga «Productos / Nuevo producto» repetía el título de la página.
- **Textos técnicos**: «Carga rápida», «Identificadores», «Code 128», «no es un EAN ni un GTIN oficial».

## Decisión

- **Precio y cantidad**:
  - «Precio para todas» y «Cantidad para todas» se aplican solos a cada variante, salvo que se cambie esa fila.
  - La fila cambiada se resalta. El ↺ devuelve el precio general; borrar la cantidad devuelve la general.
  - Se quitan los botones de aplicar en bloque y las casillas de selección.
- **Guardar desde el panel lateral**: «Guardar e imprimir etiquetas» (principal), «Guardar» y «Cancelar».
  - El aviso de variantes sin precio pasa al panel.
  - Sin diálogo de revisión.
- **Resumen lateral**: Nombre, Variantes, Precio y Stock inicial. Sale «Identificadores».
- **Pantalla final**: título con producto, variantes y unidades, y la tabla de variantes. Las cinco tarjetas repetían la tabla y se quitan.
  - Solo avisa si quedaron variantes sin precio o fotos sin subir.
  - «Terminar» pasa a «Volver a Productos».
- **Textos**:
  - SKU: «Cargar SKU propio (si no, se numera solo)».
  - El atributo muestra «Talle · 2 elegidos».
  - La tarjeta de precios muestra solo la lista de precios.

## Consecuencias

- Para poner un precio distinto a varias variantes, ahora se cambia fila por fila. Antes se podía marcar varias y aplicar. Es el caso menos común, y el general ya cubre el resto.
- No se cambió el guardado atómico ni la API.
- La verificación se hizo con Chrome por CDP a 1366 × 640 y 390 px:
  - variantes con precio y cantidad generales y una fila distinta, guardadas con esos valores;
  - producto simple con «Guardar e imprimir etiquetas», que abre el diálogo de etiquetas.
