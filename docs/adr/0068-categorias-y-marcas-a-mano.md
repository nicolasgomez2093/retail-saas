# ADR 0068 — Categorías y marcas a mano

## Contexto

Las categorías y marcas se podían crear, pero no se encontraban:

- la pantalla estaba dentro de Productos › «Herramientas», que abría en «CSV»;
- al cargar un producto, el campo Categoría solo decía «Sin categorías», sin forma de crear una.

Un comercio nuevo (Monkey) no tenía ninguna y el dueño no supo dónde agregarlas. En la pantalla, además, «Categorías» se repetía (pestaña y título), y la lista era una columna de enlaces «Editar …» muy separados.

## Decisión

- **Crear desde el producto**: debajo de Categoría y de Marca, al dar de alta o editar un producto, aparece «＋ Nueva categoría» o «＋ Nueva marca». Abre un campo en el lugar. Al agregar, la nueva queda elegida en el producto.
  - Si el nombre ya existe, sin importar mayúsculas, se elige esa y no se crea otra.
  - Enter agrega sin enviar el formulario del producto, y Escape cancela.
  - Los filtros del listado no tienen este botón.
- **Botón del listado**: «Herramientas» pasa a llamarse «Categorías, marcas y más» y abre en Categorías. «CSV» pasa a ser «Importar CSV» y va al final.
- **Pantalla de categorías y marcas**:
  - un solo campo para agregar, con «Agregar» al lado;
  - las existentes como chips, con un toque para cambiar el nombre;
  - un contador, y ningún título repetido.

## Consecuencias

- No cambia la API: se usan `POST /categories` y `POST /brands`, que ya existían.
- Verificado con Chrome por CDP a 1366 × 640 y 390 × 844, sobre una copia de la base:
  - alta desde el producto, con Enter y con el botón;
  - nombre repetido;
  - renombrar;
  - sin errores de JavaScript.
