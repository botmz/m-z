import { Router, type IRouter } from "express";
import { TestArabicTranslationBody, TestArabicTranslationResponse } from "@workspace/api-zod";
import { TranslationProviderError, translateToArabic } from "../../lib/translation";

export function createTranslationRouter(translate = translateToArabic): IRouter {
  const router: IRouter = Router();
  router.post("/translation/test", async (req, res) => {
    const input = TestArabicTranslationBody.parse(req.body);
    try {
      const result = await translate(input.text);
      res.json(TestArabicTranslationResponse.parse({
        translatedText: result.text,
        sourceLanguage: result.sourceLanguage,
        translated: result.translated,
      }));
    } catch (error) {
      if (!(error instanceof TranslationProviderError)) throw error;
      req.log?.warn(
        { reason: error.reason, providerStatus: error.providerStatus },
        "MyMemory translation request failed",
      );
      res.status(502).json({ error: error.message });
    }
  });
  return router;
}

export const translationRouter = createTranslationRouter();
