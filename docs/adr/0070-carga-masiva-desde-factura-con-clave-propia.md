# ADR 0070 — Carga masiva desde una factura (foto o PDF) con la clave de IA del comercio

## Contexto

La lectura de facturas (ADR 0064) solo aceptaba fotos y dependía de una clave de Claude del servidor. Además, los renglones que no estaban en el catálogo se descartaban. El comercio pidió subir la foto o el PDF de una compra y que se carguen todos los productos, incluso los nuevos, usando una clave de IA propia cargada en Configuración. También pidió una opción gratuita.

## Decisión

- **Clave por comercio** en Configuración → «Lectura de facturas con IA». Solo la ve y la cambia quien tiene `users:manage_tenant` (el dueño).
  - Proveedores: **Gemini** (`gemini-3.5-flash-lite`, tiene plan gratis) o **Claude** (`claude-opus-5-5`, pago por uso).
  - La pantalla ya no muestra el aviso sobre el uso de datos en el plan gratis de Gemini (lo pidió el comercio el 11/12/2026).
  - Antes de guardarla se comprueba con el proveedor listando modelos, lo que no tiene costo.
  - Se guarda cifrada con AES-256-GCM usando `SECRETS_KEY` del entorno de la API. El cifrado va atado al comercio y al proveedor: una fila copiada a otro comercio no se puede descifrar.
  - Solo quedan visibles el proveedor y los últimos 4 caracteres. La API nunca devuelve la clave.
  - Sin `SECRETS_KEY` no se pueden guardar claves, y la pantalla lo avisa. Si `SECRETS_KEY` cambia, la lectura pide volver a cargar la clave.
  - Tabla `tenant_ai_keys`, migración 054. Rutas `GET/PUT/DELETE /api/v1/settings/ai-key`.
- **Qué clave se usa:** la del comercio si tiene una. Si no, la `ANTHROPIC_API_KEY` del servidor. Si no hay ninguna, la función queda apagada.
- **Formatos:** fotos (JPEG, PNG, WebP) y **PDF** de hasta 8 MB. Claude recibe el PDF como bloque de documento y Gemini como `inline_data`.
- La lectura agrega `product`: el nombre del artículo sin talle ni color, para agrupar variantes.
- Los errores del proveedor se traducen en mensajes accionables: clave rechazada → 503 `ai_key_rejected`; sin cuota o sin crédito → 429 `ai_quota`; proveedor saturado → 503 `ai_busy`. La pantalla elige el texto por el código, porque el cliente web reemplaza los 5xx por un mensaje genérico.
- El plan gratis de Gemini responde a veces «modelo saturado» (503). En ese caso se reintenta una vez a los 2 s con `gemini-3.1-flash-lite`, también gratuito. El registro de la API guarda el código y el motivo que devuelve Google, nunca la clave.
- **Coincidencia por nombre:** un renglón sin código (o con un código desconocido) coincide con una variante existente por nombre del artículo, talle y color, solo si hay exactamente una. Así, la siguiente factura de un producto creado desde otra anterior no lo vuelve a crear.
- **Productos nuevos:** en la revisión, cada renglón sin coincidencia se propone como «Producto nuevo», con nombre, talle y color editables.
  - Los renglones con el mismo nombre forman un producto con variantes talle × color. Por producto se elige la categoría y, de forma opcional, el precio de venta.
  - Al confirmar, cada producto se crea con el alta rápida existente (`/quick-products`, con clave de idempotencia y stock 0) y después todo pasa al pedido. El stock entra cuando se recibe el pedido.
  - Un código impreso de 8 a 14 dígitos se usa como código de barras. Si no hay, se genera uno interno.
  - Si falla la creación de un producto, los ya creados quedan vinculados y el reintento no los duplica.
- La carga desde Excel/CSV queda para otra entrega: el comercio trabaja con fotos y PDF.

## Consecuencias

- Producción necesita `SECRETS_KEY` en `infra/production/.env` antes de que los comercios carguen claves.
- Cada lectura con Claude cuesta unos centavos de dólar en la cuenta del comercio. El plan gratis de Gemini tiene límites diarios y no protege la privacidad de lo enviado.
- Crear productos requiere `catalog:manage`. Quien solo administra compras ve un aviso y puede elegir productos existentes.
- La revisión en el navegador mostró que el botón «Cargar desde factura» no debe esconderse si falta la clave: queda siempre visible, el modal vuelve a consultar el estado al abrirse y, si está apagado, indica dónde activarlo.
- Las pruebas usan lectores falsos y un servidor HTTP falso para Gemini. La llamada real se prueba con una clave de verdad.
