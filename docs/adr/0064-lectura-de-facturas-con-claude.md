# ADR 0064 — Cargar un pedido de compra desde la foto de la factura

## Contexto

Cargar un pedido renglón por renglón desde la factura del proveedor es lento. El comercio pidió sacarle una foto a la factura y que el pedido se arme solo, con la posibilidad de revisarlo y editarlo antes de guardarlo.

## Decisión

- **Lectura con Claude** (`claude-opus-5-5`, SDK oficial de Go `anthropic-sdk-go/v2`), con salida estructurada (esquema JSON).
  - Se transcribe lo impreso: proveedor, CUIT, número, fecha y renglones (descripción, código, talle, color, cantidad, costo unitario). La consigna pide no inventar ni calcular datos.
  - Va con el respaldo del servidor ante rechazos (`fallbacks: "default"`).
- **Se activa con `ANTHROPIC_API_KEY`** en el entorno de la API. Sin clave, la función queda apagada (`GET /purchase-orders/invoice-scan` → `enabled: false`) y la pantalla no muestra el botón. La foto solo se manda a Anthropic cuando alguien usa la función.
- `POST /api/v1/purchase-orders/invoice-scan?store_id=…` recibe la foto (JPEG, PNG o WebP de hasta 8 MB) y **no guarda nada**: devuelve una propuesta.
  - El servidor empareja el proveedor por nombre o CUIT, y cada renglón por código de barras o SKU impreso.
  - Requiere `purchases:manage` en la sucursal, y lo verifica antes de pagar la lectura.
- **Pantalla «Cargar desde factura»** en el nuevo pedido: foto (cámara en el celular, o archivo), lectura y revisión en un modal.
  - En la revisión se elige o cambia el producto de cada renglón, se corrigen cantidad y costo, y se destildan los renglones que no van.
  - Lo aceptado pasa al formulario del pedido; el pedido se registra como siempre.

## Consecuencias

- Cada lectura tiene un costo por uso en la cuenta de Anthropic.
- La lectura puede equivocarse: la revisión es obligatoria y nada se registra sin confirmar el pedido.
- Las pruebas usan un lector falso detrás de la interfaz `InvoiceReader`. La llamada real a Claude se prueba con una clave.
