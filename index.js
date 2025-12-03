// ======================================================
// ENV & IMPORTS
// ======================================================
require("dotenv").config();

const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const admin = require("firebase-admin");
const { z } = require("zod");
const serviceAccount = require("./serviceAccountKey.json");

// ======================================================
// FIREBASE INIT
// ======================================================
admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
});

const db = admin.firestore();

// ======================================================
// CONFIG & CONSTANTS
// ======================================================
const app = express();

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.API_KEY;

// Basit fiyatlandırma (örnek)
const PRICING = {
  UNLOCK_FEE: 5,        // TL
  PER_MINUTE: 3,        // TL/dakika
  CURRENCY: "TRY",
};

// Env kontrolü (prof seviyede)
if (!API_KEY) {
  console.error("🚨 API_KEY .env içinde tanımlı değil! Örn: API_KEY=UNIGO_SUPER_SECRET_2025");
  // İstersen kapatalım:
  // process.exit(1);
}

// ======================================================
// GLOBAL SECURITY MIDDLEWARES
// ======================================================
app.use(helmet());
app.use(express.json());

app.use(
  cors({
    origin: [
      "http://localhost:5173",
      "http://localhost:3000",
      "http://127.0.0.1:3000",
    ],
    methods: ["GET", "POST"],
    allowedHeaders: ["Content-Type", "Authorization", "x-api-key"],
  })
);

// Rate limit – kaba saldırılara karşı
const apiLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 dakika
  max: 80,             // IP başı dakikada max 80 istek
  standardHeaders: true,
  legacyHeaders: false,
});
app.use("/api", apiLimiter);

// Basit loglama
app.use((req, res, next) => {
  console.log(`[${new Date().toISOString()}] ${req.method} ${req.path}`);
  next();
});

// ======================================================
// API KEY MIDDLEWARE (BASİT AUTH)
// ======================================================
function apiKeyMiddleware(req, res, next) {
  if (!API_KEY) {
    return res
      .status(500)
      .json({ success: false, error: "Server misconfigured: API key missing" });
  }

  const clientKey = req.header("x-api-key");

  if (!clientKey || clientKey !== API_KEY) {
    return res
      .status(401)
      .json({ success: false, error: "Invalid or missing API key" });
  }

  next();
}

// Tüm /api istekleri API KEY ile korunuyor
app.use("/api", apiKeyMiddleware);

// ======================================================
// VALIDATION HELPER (ZOD ile)
// ======================================================
const userInitSchema = z.object({
  uid: z.string().min(1, "uid zorunludur"),
  email: z.string().email("Geçerli bir email zorunludur"),
  name: z.string().max(100).optional().or(z.literal("")),
});

const unlockSchema = z.object({
  uid: z.string().min(1),
  scooterId: z.string().min(1),
});

const lockSchema = z.object({
  uid: z.string().min(1),
  scooterId: z.string().min(1),
});

const scooterUpdateSchema = z.object({
  scooterId: z.string().min(1),
  lat: z.number(),
  lng: z.number(),
  battery: z.number().min(0).max(100),
});

// Generic body validator
function validateBody(schema) {
  return (req, res, next) => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      const errors = result.error.errors.map((e) => e.message);
      return res.status(400).json({
        success: false,
        error: "Validation error",
        details: errors,
      });
    }
    req.body = result.data; // temizlenmiş veri
    next();
  };
}

// ======================================================
// BASİT HEALTH CHECK & ROOT
// ======================================================
app.get("/", (req, res) => {
  res.json({ success: true, message: "Unigo Backend 1 is running 🚀" });
});

app.get("/health", (req, res) => {
  res.json({
    success: true,
    status: "ok",
    time: new Date().toISOString(),
  });
});

// ======================================================
// USER INIT (KULLANICI OLUŞTURMA)
// ======================================================
app.post("/api/users/init", validateBody(userInitSchema), async (req, res) => {
  try {
    const { uid, email, name } = req.body;

    const userRef = db.collection("users").doc(uid);
    const userDoc = await userRef.get();

    if (userDoc.exists) {
      return res.json({
        success: true,
        message: "User already exists",
        exists: true,
      });
    }

    await userRef.set({
      uid,
      email,
      name: name || "",
      balance: 0,
      activeRide: null, // rideId tutulacak
      createdAt: new Date(),
    });

    return res.json({ success: true, message: "User created successfully" });
  } catch (error) {
    console.error("User init error:", error);
    return res.status(500).json({ success: false, error: "Internal server error" });
  }
});

// ======================================================
// SCOOTER UNLOCK → RIDE START
// ======================================================
app.post(
  "/api/scooter/unlock",
  validateBody(unlockSchema),
  async (req, res) => {
    try {
      const { uid, scooterId } = req.body;

      const userRef = db.collection("users").doc(uid);
      const userDoc = await userRef.get();
      if (!userDoc.exists) {
        return res.status(404).json({
          success: false,
          error: "User bulunamadı.",
        });
      }

      const scooterRef = db.collection("scooters").doc(scooterId);
      const scooterDoc = await scooterRef.get();
      if (!scooterDoc.exists) {
        return res.status(404).json({
          success: false,
          error: "Scooter bulunamadı.",
        });
      }

      const userData = userDoc.data();
      const scooterData = scooterDoc.data();

      if (userData.activeRide) {
        return res.status(400).json({
          success: false,
          error: "Kullanıcı zaten aktif sürüşte.",
        });
      }

      if (scooterData.status && scooterData.status !== "locked") {
        return res.status(400).json({
          success: false,
          error: "Scooter şu anda kullanımda.",
        });
      }

      // Yeni ride oluştur
      const rideRef = db.collection("rides").doc();
      const startTime = new Date();

      await rideRef.set({
        rideId: rideRef.id,
        uid,
        scooterId,
        startTime,
        endTime: null,
        status: "active",
        cost: 0,
        pricingSnapshot: {
          unlockFee: PRICING.UNLOCK_FEE,
          perMinute: PRICING.PER_MINUTE,
          currency: PRICING.CURRENCY,
        },
        startLocation: scooterData.lastLocation || null,
        startBattery:
          typeof scooterData.battery === "number" ? scooterData.battery : null,
      });

      // Kullanıcıya activeRide işaretle
      await userRef.update({
        activeRide: rideRef.id,
        lastRideStartAt: startTime,
      });

      // Scooter durumunu güncelle
      await scooterRef.update({
        status: "active",
        lastUnlockAt: startTime,
      });

      return res.json({
        success: true,
        message: "Scooter kilidi açıldı, sürüş başlatıldı.",
        rideId: rideRef.id,
      });
    } catch (err) {
      console.error("Unlock error:", err);
      return res.status(500).json({ success: false, error: "Server error" });
    }
  }
);

// ======================================================
// SCOOTER LOCK → RIDE END
// ======================================================
app.post(
  "/api/scooter/lock",
  validateBody(lockSchema),
  async (req, res) => {
    try {
      const { uid, scooterId } = req.body;

      const userRef = db.collection("users").doc(uid);
      const userDoc = await userRef.get();
      if (!userDoc.exists) {
        return res.status(404).json({
          success: false,
          error: "User bulunamadı.",
        });
      }

      const userData = userDoc.data();
      if (!userData.activeRide) {
        return res.status(400).json({
          success: false,
          error: "Kullanıcının aktif sürüşü yok.",
        });
      }

      const rideRef = db.collection("rides").doc(userData.activeRide);
      const rideDoc = await rideRef.get();
      if (!rideDoc.exists) {
        return res.status(404).json({
          success: false,
          error: "Ride kaydı bulunamadı.",
        });
      }

      const rideData = rideDoc.data();
      if (rideData.status !== "active") {
        return res.status(400).json({
          success: false,
          error: "Ride zaten sonlandırılmış.",
        });
      }

      const scooterRef = db.collection("scooters").doc(scooterId);
      const scooterDoc = await scooterRef.get();
      if (!scooterDoc.exists) {
        return res.status(404).json({
          success: false,
          error: "Scooter bulunamadı.",
        });
      }

      const now = new Date();
      const startTime =
        rideData.startTime instanceof admin.firestore.Timestamp
          ? rideData.startTime.toDate()
          : new Date(rideData.startTime);

      let diffMs = now.getTime() - startTime.getTime();
      if (diffMs < 0) diffMs = 0;

      const minutes = diffMs / 60000;
      const roundedMinutes = Math.max(1, Math.round(minutes)); // min 1 dk
      const cost =
        PRICING.UNLOCK_FEE + roundedMinutes * PRICING.PER_MINUTE;

      await rideRef.update({
        endTime: now,
        status: "ended",
        durationMinutes: roundedMinutes,
        cost,
      });

      await userRef.update({
        activeRide: null,
        lastRideEndAt: now,
      });

      await scooterRef.update({
        status: "locked",
        lastLockAt: now,
      });

      return res.json({
        success: true,
        message: "Sürüş başarıyla sonlandırıldı!",
        cost,
        currency: PRICING.CURRENCY,
        minutes: roundedMinutes,
      });
    } catch (err) {
      console.error("Lock error:", err);
      return res.status(500).json({ success: false, error: "Server error" });
    }
  }
);

// ======================================================
// SCOOTER LIST
// ======================================================
app.get("/api/scooters", async (req, res) => {
  try {
    const snapshot = await db.collection("scooters").get();

    const scooters = [];
    snapshot.forEach((doc) => {
      scooters.push({
        id: doc.id,
        ...doc.data(),
      });
    });

    return res.json({
      success: true,
      count: scooters.length,
      scooters,
    });
  } catch (err) {
    console.error("Scooters list error:", err);
    return res.status(500).json({ success: false, error: "Server error" });
  }
});

// ======================================================
// SCOOTER DETAIL
// ======================================================
app.get("/api/scooter/:id", async (req, res) => {
  try {
    const scooterId = req.params.id;

    if (!scooterId) {
      return res.status(400).json({
        success: false,
        error: "Scooter ID gereklidir.",
      });
    }

    const scooterRef = db.collection("scooters").doc(scooterId);
    const scooterDoc = await scooterRef.get();

    if (!scooterDoc.exists) {
      return res.status(404).json({
        success: false,
        error: "Scooter bulunamadı.",
      });
    }

    return res.json({
      success: true,
      scooterId,
      ...scooterDoc.data(),
    });
  } catch (err) {
    console.error("Scooter detail error:", err);
    return res.status(500).json({ success: false, error: "Server error" });
  }
});

// ======================================================
// SCOOTER LOCATION & BATTERY UPDATE
// ======================================================
app.post(
  "/api/scooter/update",
  validateBody(scooterUpdateSchema),
  async (req, res) => {
    try {
      const { scooterId, lat, lng, battery } = req.body;

      const scooterRef = db.collection("scooters").doc(scooterId);
      const scooterDoc = await scooterRef.get();

      if (!scooterDoc.exists) {
        return res.status(404).json({
          success: false,
          error: "Scooter bulunamadı.",
        });
      }

      await scooterRef.update({
        lastLocation: { lat, lng },
        battery,
        lastUpdateAt: new Date(),
      });

      return res.json({
        success: true,
        message: "Scooter konumu güncellendi!",
        scooterId,
        lat,
        lng,
        battery,
      });
    } catch (err) {
      console.error("Update error:", err);
      return res.status(500).json({ success: false, error: "Server error" });
    }
  }
);

// ======================================================
// 404 & GLOBAL ERROR HANDLER
// ======================================================
app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: "Route not found",
  });
});

// ======================================================
// USER PROFILE GET
// ======================================================
app.get("/api/users/:uid", async (req, res) => {
  try {
    const { uid } = req.params;

    if (!uid) {
      return res.status(400).json({
        success: false,
        error: "uid parametresi gereklidir",
      });
    }

    const userRef = db.collection("users").doc(uid);
    const userDoc = await userRef.get();

    if (!userDoc.exists) {
      return res.status(404).json({
        success: false,
        error: "User bulunamadı",
      });
    }

    return res.json({
      success: true,
      user: userDoc.data(),
    });
  } catch (err) {
    console.error("User profile error:", err);
    return res.status(500).json({ success: false, error: "Server error" });
  }
});

// (Daha ileri seviye için global error middleware de eklenebilir)

// ======================================================
// SERVER START
// ======================================================
app.listen(PORT, () => {
  console.log(`🔥 Backend 1 (PRO) running on port ${PORT}`);
});
