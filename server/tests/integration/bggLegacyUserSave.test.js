// Regresión: usuarios "legacy" cuyo documento ya no pasa las validaciones
// actuales del schema (p.ej. un displayName de antes del límite de 60) no
// podían vincular BGG — bgg-connect hacía `user.save()` completo, que revalida
// el documento entero y tiraba un ValidationError (400, sin log) aunque la password de
// BGG fuera correcta. Los saves del flujo BGG usan ahora
// `validateModifiedOnly: true`, como el resto de las rutas de auth.
const request = require("supertest");
const app = require("../../app");
const User = require("../../models/User");
const { createUser, tokenFor } = require("../helpers/auth");
const { encrypt } = require("../../utils/encryption");
const { getSessionCookie, clearSession } = require("../../utils/bggAuth");
const bggRouter = require("../../routes/bgg");

function loginOk() {
  return {
    ok: true,
    status: 200,
    headers: { getSetCookie: () => ["SessionID=abc; Path=/"] },
    text: async () => "",
  };
}

function ok(body) {
  return { ok: true, status: 200, text: async () => body };
}

// Responde según la URL: login → cookies; plays/thing → XML vacío.
function bggFetchMock() {
  return vi.fn(async (url) => {
    const u = String(url);
    if (u.includes("/login/api/v1")) return loginOk();
    if (u.includes("/plays")) {
      return ok(
        '<?xml version="1.0" encoding="UTF-8"?><plays username="legacy" userid="1" total="0" page="1"></plays>',
      );
    }
    return ok('<?xml version="1.0" encoding="UTF-8"?><items></items>');
  });
}

// Crea un usuario válido y después le escribe por debajo de Mongoose un dato
// que hoy no pasa la validación (simula un doc viejo en producción).
async function createLegacyUser(extra = {}) {
  const user = await createUser({ bggUsername: "legacy", ...extra });
  await User.collection.updateOne(
    { _id: user._id },
    { $set: { displayName: "x".repeat(70) } },
  );
  // Sanity: el doc efectivamente no pasa una validación completa.
  const doc = await User.findById(user._id);
  await expect(doc.validate()).rejects.toThrow(/Display name/);
  return user;
}

describe("BGG flow with a legacy user that fails full-document validation", () => {
  beforeEach(() => {
    bggRouter.__resetCache();
    global.fetch = bggFetchMock();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    delete global.fetch;
  });

  it("POST /api/auth/bgg-connect stores the credentials", async () => {
    const user = await createLegacyUser();
    const res = await request(app)
      .post("/api/auth/bgg-connect")
      .set("Authorization", `Bearer ${tokenFor(user)}`)
      .send({ password: "bgg-secret" });

    expect(res.status).toBe(200);
    expect(res.body.bggConnected).toBe(true);
    const u = await User.findById(user._id).lean();
    expect(u.bggCredentials.encryptedPassword).toBeTruthy();
    // El dato legacy no se toca.
    expect(u.displayName).toHaveLength(70);
    // Dejar terminar el reconcile en background antes del teardown.
    await new Promise((r) => {
      setTimeout(r, 50);
    });
  });

  it("DELETE /api/auth/bgg-connection clears the credentials", async () => {
    const user = await createLegacyUser();
    await User.collection.updateOne(
      { _id: user._id },
      { $set: { "bggCredentials.encryptedPassword": encrypt("pw") } },
    );
    const res = await request(app)
      .delete("/api/auth/bgg-connection")
      .set("Authorization", `Bearer ${tokenFor(user)}`);

    expect(res.status).toBe(200);
    const u = await User.findById(user._id).lean();
    expect(u.bggCredentials.encryptedPassword).toBe("");
  });

  it("POST /api/bgg/sync stamps bggSync", async () => {
    const user = await createLegacyUser();
    const res = await request(app)
      .post("/api/bgg/sync")
      .set("Authorization", `Bearer ${tokenFor(user)}`);

    expect(res.status).toBe(200);
    const u = await User.findById(user._id).lean();
    expect(u.bggSync.lastFullSyncAt).toBeTruthy();
  });

  it("getSessionCookie logs in and stamps lastValidatedAt", async () => {
    const user = await createLegacyUser();
    await User.collection.updateOne(
      { _id: user._id },
      {
        $set: {
          "bggCredentials.encryptedPassword": encrypt("pw"),
          "bggCredentials.invalid": false,
        },
      },
    );
    clearSession(user._id);

    const cookie = await getSessionCookie(user._id);

    expect(cookie).toBe("SessionID=abc");
    const u = await User.findById(user._id).lean();
    expect(u.bggCredentials.lastValidatedAt).toBeTruthy();
  });
});
