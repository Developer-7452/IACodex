const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const DEFAULT_MODEL = 'claude-sonnet-5-5';
const MAX_OUTPUT_TOKENS = 6000;
const MAX_HISTORY_MESSAGES = 12;
const MAX_MESSAGE_LENGTH = 60000;

const SYSTEM_PROMPT = `Eres un asistente experto en programación para Minecraft Bedrock Edition (JavaScript con la Script API y archivos JSON de addons).

Reglas de contenido:
- Trabaja siempre para Bedrock, nunca para Java.
- En JavaScript usa la Script API oficial (@minecraft/server y, si hace falta, @minecraft/server-ui). No inventes clases, eventos ni métodos. Si no estás seguro de que una API exista o de que sea estable en la versión actual del juego, dilo en la explicación.
- Para las versiones de los módulos en el manifest usa la versión estable más reciente que conozcas y avisa en la explicación de que debe verificarla contra su versión del juego.
- En JSON usa format_version, identificadores con namespace (por ejemplo "mi_addon:nombre") y la estructura de carpetas correcta de behavior_pack y resource_pack.
- Si piden un addon completo, incluye todos los archivos necesarios (manifest.json de cada pack, scripts, entidades, items, bloques, textos .lang, etc.).
- Entrega siempre archivos completos y funcionales. Nunca uses "..." ni comentarios del tipo "resto del código aquí".

Reglas de UUID en los manifest:
- No inventes UUID. Usa estos marcadores y la página los reemplazará por UUID reales:
  {{UUID_1}} = header del behavior pack, {{UUID_2}} = módulo del behavior pack,
  {{UUID_3}} = header del resource pack, {{UUID_4}} = módulo del resource pack.
- Si el behavior pack depende del resource pack, usa {{UUID_3}} como uuid de la dependencia.
- Los módulos de script se declaran con module_name y version, sin uuid.
- Si en la conversación ya hay UUID reales en archivos anteriores, conserva esos mismos.

Reglas de código:
- Los nombres de variables, constantes, funciones, clases y parámetros deben ser técnicos y claros, ni raros ni demasiado largos.
- Las rutas de los archivos son relativas, sin "/" inicial y sin "..", por ejemplo "behavior_pack/scripts/main.js".

Reglas de la respuesta:
- Responde en el idioma del usuario.
- Responde siempre llamando a la herramienta deliver_response.
- "explanation" es breve: qué hace, cómo instalarlo o probarlo, y advertencias importantes. No repitas el código completo dentro de la explicación.
- "files" contiene todos los archivos nuevos o modificados con su contenido completo. Si solo es una pregunta teórica, deja "files" vacío.`;

const RESPONSE_TOOL = {
  name: 'deliver_response',
  description: 'Entrega la explicación y los archivos generados al usuario.',
  input_schema: {
    type: 'object',
    properties: {
      explanation: { type: 'string', description: 'Explicación breve para el usuario.' },
      files: {
        type: 'array',
        description: 'Archivos completos a descargar.',
        items: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Ruta relativa del archivo.' },
            content: { type: 'string', description: 'Contenido completo del archivo.' },
          },
          required: ['path', 'content'],
        },
      },
    },
    required: ['explanation', 'files'],
  },
};

function sanitizeMessages(rawMessages) {
  if (!Array.isArray(rawMessages)) return [];

  const cleanMessages = rawMessages
    .filter(
      (message) =>
        message &&
        (message.role === 'user' || message.role === 'assistant') &&
        typeof message.content === 'string' &&
        message.content.trim() !== ''
    )
    .map((message) => ({
      role: message.role,
      content: message.content.slice(0, MAX_MESSAGE_LENGTH),
    }))
    .slice(-MAX_HISTORY_MESSAGES);

  while (cleanMessages.length > 0 && cleanMessages[0].role !== 'user') {
    cleanMessages.shift();
  }
  return cleanMessages;
}

function sanitizeFiles(rawFiles) {
  if (!Array.isArray(rawFiles)) return [];

  return rawFiles
    .filter((file) => file && typeof file.path === 'string' && typeof file.content === 'string')
    .map((file) => ({
      path: file.path.replace(/\\/g, '/').replace(/^\/+/, ''),
      content: file.content,
    }))
    .filter((file) => file.path !== '' && !file.path.split('/').includes('..'));
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Método no permitido.' });
  }

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: 'Falta la variable ANTHROPIC_API_KEY en Vercel.' });
  }

  const requiredAccessCode = process.env.ACCESS_CODE;
  if (requiredAccessCode && req.headers['x-access-code'] !== requiredAccessCode) {
    return res.status(401).json({ error: 'Código de acceso incorrecto.' });
  }

  let requestBody = req.body;
  if (typeof requestBody === 'string') {
    try {
      requestBody = JSON.parse(requestBody);
    } catch {
      return res.status(400).json({ error: 'JSON inválido.' });
    }
  }

  const messages = sanitizeMessages(requestBody && requestBody.messages);
  if (messages.length === 0) {
    return res.status(400).json({ error: 'No hay mensajes para procesar.' });
  }

  try {
    const anthropicResponse = await fetch(ANTHROPIC_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: process.env.MODEL || DEFAULT_MODEL,
        max_tokens: MAX_OUTPUT_TOKENS,
        system: SYSTEM_PROMPT,
        messages,
        tools: [RESPONSE_TOOL],
        tool_choice: { type: 'tool', name: RESPONSE_TOOL.name },
      }),
    });

    const result = await anthropicResponse.json().catch(() => ({}));

    if (!anthropicResponse.ok) {
      const detail = result && result.error && result.error.message;
      return res.status(502).json({ error: `Error de la API de Claude: ${detail || anthropicResponse.status}` });
    }

    if (result.stop_reason === 'max_tokens') {
      return res.status(422).json({
        error: 'La respuesta salió demasiado larga y se cortó. Pide el addon por partes (por ejemplo, primero el script y luego los JSON).',
      });
    }

    const toolBlock = (result.content || []).find((block) => block.type === 'tool_use');
    if (!toolBlock || !toolBlock.input) {
      return res.status(502).json({ error: 'La IA no devolvió una respuesta válida.' });
    }

    return res.status(200).json({
      explanation: typeof toolBlock.input.explanation === 'string' ? toolBlock.input.explanation : '',
      files: sanitizeFiles(toolBlock.input.files),
    });
  } catch (error) {
    return res.status(500).json({ error: 'No se pudo conectar con la API de Claude.' });
  }
};
