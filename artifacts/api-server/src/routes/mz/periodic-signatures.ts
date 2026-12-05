import { Router, type IRouter } from "express";
import {
  GetPeriodicSignatureMediaParams,
  GetPeriodicSignatureSettingsResponse,
  UpdatePeriodicSignatureSettingsBody,
  UpdatePeriodicSignatureSettingsResponse,
} from "@workspace/api-zod";
import { pool, audit } from "../../lib/store";
import { streamScheduledMedia, verifyScheduledUpload } from "../../lib/scheduled-storage";

export const periodicSignaturesRouter: IRouter = Router();

async function listSettings() {
  const { rows } = await pool.query(
    `SELECT d.id AS "destinationId",d.name AS "destinationName",d.username AS "destinationUsername",
      COALESCE(ps.enabled,
        COALESCE(
          (d.config->>'signatureEnabled')::boolean,
          length(trim(COALESCE(d.config->>'suffix',''))) > 0
        )
        AND length(trim(COALESCE(d.config->>'suffix',''))) > 0) AS enabled,
      COALESCE(ps.count_every,5) AS "countEvery",
      COALESCE(ps.text,d.config->>'suffix','') AS text,
      ps.photo_object_path AS "photoObjectPath",ps.photo_mime_type AS "photoMimeType",
      ps.photo_filename AS "photoFilename",ps.photo_size AS "photoSize",ps.link_url AS "linkUrl",
      COALESCE(state.messages_since_last_signature,0) AS "messagesSinceLastSignature"
     FROM destination_channels d
     LEFT JOIN destination_periodic_signatures ps ON ps.destination_id=d.id
     LEFT JOIN destination_signature_state state ON state.destination_id=d.id
     ORDER BY d.id`,
  );
  return GetPeriodicSignatureSettingsResponse.parse(rows);
}

periodicSignaturesRouter.get("/periodic-signatures", async (_req, res) => {
  res.json(await listSettings());
});

periodicSignaturesRouter.put("/periodic-signatures", async (req, res) => {
  const { settings } = UpdatePeriodicSignatureSettingsBody.parse(req.body);
  const destinationIds = settings.map((setting) => setting.destinationId);
  if (new Set(destinationIds).size !== destinationIds.length) {
    res.status(400).json({ error: "لا تكرر إعداد الوجهة نفسها" });
    return;
  }

  for (const setting of settings) {
    const hasPhoto = setting.photoObjectPath !== null;
    const hasAnyContent = Boolean(setting.text.trim() || hasPhoto || setting.linkUrl?.trim());
    if (setting.enabled && !hasAnyContent) {
      res.status(400).json({ error: "أضف نصًا أو صورة أو رابطًا قبل تفعيل الإرسال الدوري" });
      return;
    }
    if (setting.linkUrl) {
      try {
        const parsed = new URL(setting.linkUrl);
        if (parsed.protocol !== "https:") throw new Error("invalid protocol");
      } catch {
        res.status(400).json({ error: "يجب أن يبدأ الرابط بـ https://" });
        return;
      }
    }
    const photoMetadata = [setting.photoMimeType, setting.photoFilename, setting.photoSize];
    if (hasPhoto) {
      if (photoMetadata.some((value) => value === null)) {
        res.status(400).json({ error: "بيانات الصورة غير مكتملة؛ أعد رفعها" });
        return;
      }
      if (!["image/jpeg", "image/png", "image/webp"].includes(setting.photoMimeType!)) {
        res.status(400).json({ error: "صيغة الصورة غير مدعومة" });
        return;
      }
      await verifyScheduledUpload(
        setting.photoObjectPath!,
        setting.photoMimeType!,
        setting.photoSize!,
      );
    } else if (photoMetadata.some((value) => value !== null)) {
      res.status(400).json({ error: "احذف بيانات الصورة أو أعد رفع الصورة" });
      return;
    }
    if (setting.photoObjectPath && setting.text.length > 1024) {
      res.status(400).json({ error: "نص وصف الصورة يجب ألا يتجاوز 1024 حرفًا" });
      return;
    }
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const setting of settings) {
      const exists = await client.query(
        "SELECT id FROM destination_channels WHERE id=$1 FOR KEY SHARE",
        [setting.destinationId],
      );
      if (!exists.rows.length) {
        throw Object.assign(new Error("إحدى الوجهات المحددة لم تعد موجودة"), { status: 404 });
      }
      const previous = await client.query(
        `SELECT count_every AS "countEvery"
         FROM destination_periodic_signatures
         WHERE destination_id=$1
         FOR UPDATE`,
        [setting.destinationId],
      );
      const intervalChanged = previous.rows.length === 0 ||
        Number(previous.rows[0].countEvery) !== setting.countEvery;
      await client.query(
        `INSERT INTO destination_periodic_signatures(
          destination_id,enabled,count_every,text,photo_object_path,photo_mime_type,
          photo_filename,photo_size,link_url,updated_at
        ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,now())
        ON CONFLICT(destination_id) DO UPDATE SET
          enabled=EXCLUDED.enabled,count_every=EXCLUDED.count_every,text=EXCLUDED.text,
          photo_object_path=EXCLUDED.photo_object_path,photo_mime_type=EXCLUDED.photo_mime_type,
          photo_filename=EXCLUDED.photo_filename,photo_size=EXCLUDED.photo_size,
          link_url=EXCLUDED.link_url,updated_at=now()`,
        [
          setting.destinationId, setting.enabled, setting.countEvery, setting.text,
          setting.photoObjectPath, setting.photoMimeType, setting.photoFilename,
          setting.photoSize, setting.linkUrl,
        ],
      );
      if (intervalChanged) {
        await client.query(
          `INSERT INTO destination_signature_state(destination_id,messages_since_last_signature,updated_at)
           VALUES($1,0,now())
           ON CONFLICT(destination_id) DO UPDATE SET
             messages_since_last_signature=0,updated_at=now()`,
          [setting.destinationId],
        );
      }
      if (!setting.enabled || intervalChanged) {
        await client.query(
          `UPDATE destination_signature_outbox
           SET status='cancelled',error=$2,updated_at=now()
           WHERE destination_id=$1 AND status IN ('pending','retrying')`,
          [
            setting.destinationId,
            setting.enabled
              ? "أُلغي الإرسال المعلّق بعد تغيير عدد الرسائل"
              : "أُلغي الإرسال المعلّق لأن التوقيع الدوري متوقف",
          ],
        );
      } else {
        await client.query(
          `UPDATE destination_signature_outbox
           SET text=$2,photo_object_path=$3,photo_mime_type=$4,photo_filename=$5,
             photo_size=$6,link_url=$7,error=NULL,updated_at=now()
           WHERE destination_id=$1 AND status IN ('pending','retrying')`,
          [
            setting.destinationId, setting.text, setting.photoObjectPath,
            setting.photoMimeType, setting.photoFilename, setting.photoSize, setting.linkUrl,
          ],
        );
      }
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  await audit("info", "signature", `تم حفظ إعدادات التوقيع الدوري لـ ${settings.length} وجهة`);
  res.json(UpdatePeriodicSignatureSettingsResponse.parse(await listSettings()));
});

periodicSignaturesRouter.get("/periodic-signatures/:destinationId/media", async (req, res) => {
  const { destinationId } = GetPeriodicSignatureMediaParams.parse(req.params);
  const { rows } = await pool.query(
    `SELECT photo_object_path AS "photoObjectPath",photo_mime_type AS "photoMimeType"
     FROM destination_periodic_signatures WHERE destination_id=$1`,
    [destinationId],
  );
  const photo = rows[0];
  if (!photo?.photoObjectPath || !photo.photoMimeType) {
    res.status(404).json({ error: "لا توجد صورة محفوظة لهذا التوقيع" });
    return;
  }
  await streamScheduledMedia(photo.photoObjectPath, photo.photoMimeType, res);
});
