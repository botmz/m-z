import { Router, type IRouter } from "express";
import { TestArabicTranslationBody, TestArabicTranslationResponse } from "@workspace/api-zod";
import { translateToArabic } from "../../lib/translation";

export function createTranslationRouter(translate = translateToArabic): IRouter {
  const router: IRouter = Router();
  router.post("/translation/test", async (req, res) => {
    const input = TestArabicTranslationBody.parse(req.body);
    const result = await translate(input.text);
    res.json(TestArabicTranslationResponse.parse({
      translatedText: result.text,
      sourceLanguage: result.sourceLanguage,
      translated: result.translated,
    }));
  });
  return router;
}

export const translationRouter = createTranslationRouter();
