const path = require('path');
const express = require('express');
const cors = require('cors');
const morgan = require('morgan');
require('dotenv').config();

// Google Cloud Text-to-Speech client
const textToSpeech = require('@google-cloud/text-to-speech');

// Если GOOGLE_APPLICATION_CREDENTIALS не задана, выведем подсказку в консоль
if (!process.env.GOOGLE_APPLICATION_CREDENTIALS) {
  console.warn(
    '[WARNING] Переменная окружения GOOGLE_APPLICATION_CREDENTIALS не установлена.\n' +
      'Сервис Google Cloud Text-to-Speech не сможет работать без JSON-ключа.\n' +
      'См. инструкции в README.md.'
  );
}

const client = new textToSpeech.TextToSpeechClient();

// Кэш для голосов (чтобы не запрашивать каждый раз)
const voicesCache = new Map();

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.use(morgan('dev'));

// Отдаём статические файлы фронтенда из папки public
app.use(express.static(path.join(__dirname, 'public')));

// API-эндпоинт для озвучивания текста
app.post('/api/synthesize', async (req, res) => {
  try {
    const { text, gender, speed, languageCode } = req.body || {};

    if (!text || typeof text !== 'string' || !text.trim()) {
      return res.status(400).json({ error: 'Поле \"text\" обязательно.' });
    }

    // Ограничим длину текста, чтобы не улететь в лимиты
    if (text.length > 5000) {
      return res
        .status(400)
        .json({ error: 'Текст слишком длинный (максимум 5000 символов).' });
    }

    // Пол голоса
    let ssmlGender = 'NEUTRAL';
    if (gender === 'FEMALE') ssmlGender = 'FEMALE';
    if (gender === 'MALE') ssmlGender = 'MALE';

    // Язык (поддержка только трех языков)
    const allowedLanguages = new Set([
      'uk-UA', // Украинский
      'ru-RU', // Русский
      'en-US', // Английский
    ]);
    let finalLanguageCode = 'uk-UA';
    if (typeof languageCode === 'string' && allowedLanguages.has(languageCode)) {
      finalLanguageCode = languageCode;
    }

    // Скорость (говорение)
    let speakingRate = 1.0;
    if (typeof speed === 'number' && !isNaN(speed)) {
      // ограничим от 0.5 до 2.0
      speakingRate = Math.min(2.0, Math.max(0.5, speed));
    } else if (speed !== undefined) {
      // Попробуем преобразовать строку в число
      const parsedSpeed = parseFloat(speed);
      if (!isNaN(parsedSpeed)) {
        speakingRate = Math.min(2.0, Math.max(0.5, parsedSpeed));
      }
    }

    // Функция для получения доступного голоса через API с кэшированием
    async function getAvailableVoice(langCode, gender) {
      const cacheKey = `${langCode}-${gender}`;
      
      // Проверяем кэш
      if (voicesCache.has(cacheKey)) {
        return voicesCache.get(cacheKey);
      }
      
      try {
        const [result] = await client.listVoices({ languageCode: langCode });
        const voices = result.voices || [];
        
        // Ищем Neural2 голоса сначала, потом Wavenet, потом Standard
        const neuralVoices = voices.filter(v => 
          v.name.includes('Neural2') && 
          v.ssmlGender === gender &&
          v.languageCodes.includes(langCode)
        );
        
        if (neuralVoices.length > 0) {
          const voice = { languageCode: langCode, name: neuralVoices[0].name };
          voicesCache.set(cacheKey, voice);
          return voice;
        }
        
        const wavenetVoices = voices.filter(v => 
          v.name.includes('Wavenet') && 
          v.ssmlGender === gender &&
          v.languageCodes.includes(langCode)
        );
        
        if (wavenetVoices.length > 0) {
          const voice = { languageCode: langCode, name: wavenetVoices[0].name };
          voicesCache.set(cacheKey, voice);
          return voice;
        }
        
        // Если ничего не найдено, используем первый доступный голос нужного пола
        const anyVoice = voices.find(v => 
          v.ssmlGender === gender &&
          v.languageCodes.includes(langCode)
        );
        
        if (anyVoice) {
          const voice = { languageCode: langCode, name: anyVoice.name };
          voicesCache.set(cacheKey, voice);
          return voice;
        }
      } catch (err) {
        console.error(`[TTS] Ошибка при получении списка голосов для ${langCode}:`, err.message);
      }
      
      // Если не нашли через API, используем стандартный подход
      const fallback = { languageCode: langCode, ssmlGender };
      voicesCache.set(cacheKey, fallback);
      return fallback;
    }

    // Получаем правильный голос для языка
    const voiceConfig = await getAvailableVoice(finalLanguageCode, ssmlGender);
    
    // ВАЖНО: Убеждаемся, что languageCode явно указан для правильного языка озвучки
    // Google Cloud TTS будет озвучивать текст на указанном языке, независимо от языка текста
    // Если пользователь выбрал польский язык, текст будет озвучен на польском, даже если текст написан на другом языке
    const finalVoiceConfig = {
      ...(voiceConfig.name ? { name: voiceConfig.name } : { ssmlGender: ssmlGender }),
      languageCode: finalLanguageCode // Явно указываем язык озвучки из селектора (в конце, чтобы гарантировать правильный язык)
    };
    
    console.log(`[TTS] Генерация речи: язык озвучки=${finalLanguageCode}, голос=${voiceConfig.name || ssmlGender}, скорость=${speakingRate}`);
    console.log(`[TTS] Текст будет озвучен на языке: ${finalLanguageCode}, независимо от языка текста`);

    const request = {
      input: { text }, // Текст может быть на любом языке
      voice: finalVoiceConfig, // Но озвучка будет на выбранном языке из селектора
      audioConfig: {
        audioEncoding: 'MP3',
        speakingRate,
      },
    };

    let response;
    try {
      [response] = await client.synthesizeSpeech(request);
    } catch (voiceError) {
      // Если конкретный голос не найден, пробуем стандартный подход
      if (voiceConfig && voiceError.message && (voiceError.message.includes('voice') || voiceError.message.includes('not found'))) {
        console.log(`[TTS] Голос ${voiceConfig.name} не найден, используем стандартный выбор для ${finalLanguageCode}`);
        // ВАЖНО: Явно указываем languageCode, чтобы текст озвучивался на выбранном языке
        const fallbackRequest = {
          input: { text }, // Текст может быть на любом языке
          voice: {
            languageCode: finalLanguageCode, // Но озвучка будет на выбранном языке
            ssmlGender: ssmlGender,
          },
          audioConfig: {
            audioEncoding: 'MP3',
            speakingRate,
          },
        };
        [response] = await client.synthesizeSpeech(fallbackRequest);
      } else {
        throw voiceError;
      }
    }

    const audioContent = response.audioContent;
    if (!audioContent) {
      return res
        .status(500)
        .json({ error: 'Не удалось получить аудио от Google TTS.' });
    }

    // Отдаём mp3 как бинарный поток
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="tts-output.mp3"'
    );
    return res.send(Buffer.from(audioContent, 'binary'));
  } catch (err) {
    console.error('Ошибка при синтезе речи:', err);
    const message =
      err && err.message
        ? err.message
        : 'Внутренняя ошибка сервера при синтезе речи.';
    return res.status(500).json({ error: message });
  }
});

app.listen(PORT, () => {
  console.log(`Сервер запущен на http://localhost:${PORT}`);
});


