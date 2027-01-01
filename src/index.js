const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization"
};

const json = (data, status = 200) => new Response(
  JSON.stringify(data),
  {
    status,
    headers: {
      ...cors,
      "Content-Type": "application/json"
    }
  }
);

const error = (message, status = 400) =>
  json({ success: false, message }, status);

const uid = () => crypto.randomUUID();

const validStatuses = ["Available", "Sold"];
const validConditions = ["New", "Used"];

const enquiryStatuses = [
  "New",
  "Contacted",
  "Approved",
  "In Progress",
  "Completed",
  "Declined"
];

async function ensureColumn(db, table, column, definition) {
  const info = await db.prepare(
    `PRAGMA table_info(${table})`
  ).all();

  if (!(info.results || []).some(row => row.name === column)) {
    await db.prepare(
      `ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`
    ).run();
  }
}

async function initializeDB(db) {
  await db.batch([
    db.prepare(`
      CREATE TABLE IF NOT EXISTS vehicles (
        id TEXT PRIMARY KEY,
        vehicle_code TEXT,
        make TEXT NOT NULL,
        model TEXT NOT NULL,
        year INTEGER,
        price REAL NOT NULL,
        currency TEXT NOT NULL DEFAULT 'USD',
        condition TEXT NOT NULL DEFAULT 'Used',
        body TEXT,
        transmission TEXT,
        fuel TEXT,
        mileage TEXT,
        colour TEXT,
        location TEXT,
        status TEXT NOT NULL DEFAULT 'Available',
        description TEXT,
        vin TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `),

    db.prepare(`
      CREATE TABLE IF NOT EXISTS vehicle_images (
        id TEXT PRIMARY KEY,
        vehicle_id TEXT NOT NULL,
        image_key TEXT NOT NULL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `),

    db.prepare(`
      CREATE TABLE IF NOT EXISTS enquiries (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT,
        phone TEXT NOT NULL,
        country TEXT,
        vehicle_id TEXT,
        vehicle TEXT,
        message TEXT,
        status TEXT DEFAULT 'New',
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `)
  ]);

  await ensureColumn(db, "vehicles", "vehicle_code", "TEXT");
  await ensureColumn(db, "vehicles", "currency", "TEXT NOT NULL DEFAULT 'USD'");
  await ensureColumn(db, "vehicles", "vin", "TEXT");

  const enquiryColumns = {
    address: "TEXT",
    city: "TEXT",
    state: "TEXT",
    postal_code: "TEXT",
    destination_country: "TEXT",
    payment_method: "TEXT",
    vehicle_code: "TEXT",
    vehicle_year: "INTEGER",
    vehicle_make: "TEXT",
    vehicle_model: "TEXT",
    vehicle_price: "REAL",
    vehicle_currency: "TEXT",
    vehicle_condition: "TEXT",
    vehicle_mileage: "TEXT",
    vehicle_transmission: "TEXT",
    vehicle_fuel: "TEXT",
    vehicle_body: "TEXT",
    vehicle_colour: "TEXT"
  };

  for (const [column, definition] of Object.entries(enquiryColumns)) {
    await ensureColumn(db, "enquiries", column, definition);
  }

  const missing = await db.prepare(`
    SELECT id FROM vehicles
    WHERE vehicle_code IS NULL OR vehicle_code=''
    ORDER BY created_at ASC
  `).all();

  for (const row of missing.results || []) {
    const seq = await db.prepare(`
      SELECT COUNT(*) AS n FROM vehicles
      WHERE vehicle_code IS NOT NULL AND vehicle_code<>''
    `).first();

    const code = `VDM-${String((seq?.n || 0) + 1).padStart(5, "0")}`;

    await db.prepare(
      "UPDATE vehicles SET vehicle_code=? WHERE id=?"
    ).bind(code, row.id).run();
  }

  await db.prepare(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_vehicles_vehicle_code
    ON vehicles(vehicle_code)
  `).run();
}

function authorized(request, env) {
  return !!env.ADMIN_TOKEN &&
    request.headers.get("Authorization") === "Bearer " + env.ADMIN_TOKEN;
}

function requireAdmin(request, env) {
  return authorized(request, env)
    ? null
    : error("Unauthorized. Please log in.", 401);
}

async function getImages(db, vehicleId) {
  const result = await db.prepare(`
    SELECT id, image_key FROM vehicle_images
    WHERE vehicle_id=?
  `).bind(vehicleId).all();

  return (result.results || []).map(x => ({
    id: x.id,
    url: "/images/" + encodeURIComponent(x.image_key)
  }));
}

async function getVehicle(db, id) {
  const vehicle = await db.prepare(`
    SELECT * FROM vehicles
    WHERE id=? OR vehicle_code=?
  `).bind(id, id).first();

  if (!vehicle) return null;

  vehicle.photos = await getImages(db, vehicle.id);

  return vehicle;
}

async function listVehicles(db, includeSold = false) {
  const sql = includeSold
    ? "SELECT * FROM vehicles ORDER BY created_at DESC"
    : "SELECT * FROM vehicles WHERE status='Available' ORDER BY created_at DESC";

  const result = await db.prepare(sql).all();

  return Promise.all(
    (result.results || []).map(async vehicle => ({
      ...vehicle,
      photos: await getImages(db, vehicle.id)
    }))
  );
}

async function nextVehicleCode(db) {
  const row = await db.prepare(`
    SELECT MAX(CAST(SUBSTR(vehicle_code,5) AS INTEGER)) AS n
    FROM vehicles
    WHERE vehicle_code LIKE 'VDM-%'
  `).first();

  return `VDM-${String((Number(row?.n) || 0) + 1).padStart(5, "0")}`;
}

async function createVehicle(body, db) {
  if (
    !body.make ||
    !body.model ||
    body.price === undefined ||
    !Number.isFinite(Number(body.price)) ||
    Number(body.price) < 0
  ) {
    return error("Make, model and a valid price are required.");
  }

  if (body.status && !validStatuses.includes(body.status)) {
    return error("Invalid vehicle status.");
  }

  if (body.condition && !validConditions.includes(body.condition)) {
    return error("Condition must be New or Used.");
  }

  const id = uid();
  const code = await nextVehicleCode(db);

  await db.prepare(`
    INSERT INTO vehicles (
      id, vehicle_code, make, model, year, price, currency,
      condition, body, transmission, fuel, mileage, colour,
      location, status, description, vin
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    id,
    code,
    String(body.make).slice(0, 100),
    String(body.model).slice(0, 100),
    Number(body.year) || null,
    Number(body.price),
    String(body.currency || "USD").slice(0, 3),
    body.condition || "Used",
    body.body || "",
    body.transmission || "",
    body.fuel || "",
    body.mileage || "",
    body.colour || "",
    body.location || "",
    body.status || "Available",
    body.description || "",
    body.vin || ""
  ).run();

  return json({
    success: true,
    vehicle: await getVehicle(db, id)
  }, 201);
}

async function handleRequest(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  if (method === "OPTIONS") {
    return new Response(null, { headers: cors });
  }

  if (!path.startsWith("/api/") && !path.startsWith("/images/")) {
    if (!env.ASSETS) {
      return new Response(
        "Website assets binding ASSETS is missing.",
        { status: 500 }
      );
    }

    return env.ASSETS.fetch(request);
  }

  if (!env.DB) {
    return error("D1 database binding DB is missing.", 500);
  }

  await initializeDB(env.DB);

  if (path === "/api/admin/login" && method === "POST") {
    const body = await request.json();

    if (!env.ADMIN_USERNAME || !env.ADMIN_PASSWORD || !env.ADMIN_TOKEN) {
      return error("Admin credentials are not configured.", 500);
    }

    if (
      body.username !== env.ADMIN_USERNAME ||
      body.password !== env.ADMIN_PASSWORD
    ) {
      return error("Incorrect username or password.", 401);
    }

    return json({
      success: true,
      token: env.ADMIN_TOKEN,
      message: "Login successful"
    });
  }

  if (path.startsWith("/images/") && method === "GET") {
    if (!env.IMAGES) {
      return error("Image storage is not configured.", 500);
    }

    let key;

    try {
      key = decodeURIComponent(path.slice(8));
    } catch {
      return error("Invalid image address.");
    }

    const object = await env.IMAGES.get(key);

    if (!object) {
      return error("Image not found.", 404);
    }

    const headers = new Headers(cors);

    object.writeHttpMetadata(headers);
    headers.set("Cache-Control", "public, max-age=86400");
    headers.set("ETag", object.httpEtag);

    return new Response(object.body, { headers });
  }

  if (
    (path === "/api/vehicles" || path === "/api/homes") &&
    method === "GET"
  ) {
    return json({
      success: true,
      vehicles: await listVehicles(env.DB)
    });
  }

  if (
    (path.startsWith("/api/vehicles/") ||
      path.startsWith("/api/homes/")) &&
    method === "GET"
  ) {
    const vehicle = await getVehicle(
      env.DB,
      decodeURIComponent(path.split("/").pop())
    );

    if (!vehicle || vehicle.status !== "Available") {
      return error("Vehicle not found.", 404);
    }

    return json({ success: true, vehicle });
  }

  if (path === "/api/enquiries" && method === "POST") {
    const body = await request.json();

    if (
      !body.name ||
      !body.phone ||
      !body.address ||
      !body.city ||
      !body.destination_country ||
      !["Full Payment", "Mortgage"].includes(body.payment_method)
    ) {
      return error(
        "Please complete your name, phone, shipping address, destination country and payment preference."
      );
    }

    const vehicle = await getVehicle(
      env.DB,
      String(body.vehicle_id || "")
    );

    if (!vehicle || vehicle.status !== "Available") {
      return error(
        "The selected vehicle is no longer available. Please choose another vehicle.",
        409
      );
    }

    const reference =
      `VDM-APP-${new Date().getFullYear()}-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;

    await env.DB.prepare(`
      INSERT INTO enquiries (
        id, name, email, phone, country, vehicle_id, vehicle,
        message, address, city, state, postal_code,
        destination_country, payment_method, vehicle_code,
        vehicle_year, vehicle_make, vehicle_model, vehicle_price,
        vehicle_currency, vehicle_condition, vehicle_mileage,
        vehicle_transmission, vehicle_fuel, vehicle_body, vehicle_colour
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      reference,
      String(body.name).slice(0, 120),
      String(body.email || "").slice(0, 150),
      String(body.phone).slice(0, 60),
      String(body.destination_country).slice(0, 100),
      vehicle.id,
      `${vehicle.year || ""} ${vehicle.make} ${vehicle.model}`.trim(),
      String(body.message || "").slice(0, 3000),
      String(body.address).slice(0, 500),
      String(body.city).slice(0, 120),
      String(body.state || "").slice(0, 120),
      String(body.postal_code || "").slice(0, 40),
      String(body.destination_country).slice(0, 100),
      body.payment_method,
      vehicle.vehicle_code,
      vehicle.year,
      vehicle.make,
      vehicle.model,
      vehicle.price,
      vehicle.currency,
      vehicle.condition,
      vehicle.mileage,
      vehicle.transmission,
      vehicle.fuel,
      vehicle.body,
      vehicle.colour
    ).run();

    return json({
      success: true,
      reference,
      message: "Your vehicle application has been received."
    }, 201);
  }

  if (path.startsWith("/api/admin/")) {
    const denied = requireAdmin(request, env);

    if (denied) return denied;
  }

  if (path === "/api/admin/vehicles" && method === "GET") {
    return json({
      success: true,
      vehicles: await listVehicles(env.DB, true)
    });
  }

  if (path === "/api/admin/statistics" && method === "GET") {
    const totals = await env.DB.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status='Available' THEN 1 ELSE 0 END) AS available,
        SUM(CASE WHEN status='Sold' THEN 1 ELSE 0 END) AS sold
      FROM vehicles
    `).first();

    const apps = await env.DB.prepare(
      "SELECT COUNT(*) AS total FROM enquiries"
    ).first();

    return json({
      success: true,
      vehicles: totals,
      enquiries: apps?.total || 0
    });
  }

  if (path === "/api/admin/vehicles" && method === "POST") {
    return createVehicle(await request.json(), env.DB);
  }

  if (
    path.startsWith("/api/admin/vehicles/") &&
    method === "PUT"
  ) {
    const id = decodeURIComponent(path.split("/").pop());
    const body = await request.json();

    const old = await env.DB.prepare(
      "SELECT id FROM vehicles WHERE id=?"
    ).bind(id).first();

    if (!old) return error("Vehicle not found.", 404);

    if (body.status && !validStatuses.includes(body.status)) {
      return error("Invalid vehicle status.");
    }

    if (body.condition && !validConditions.includes(body.condition)) {
      return error("Condition must be New or Used.");
    }

    const fields = [
      "make", "model", "year", "price", "currency",
      "condition", "body", "transmission", "fuel",
      "mileage", "colour", "location", "status",
      "description", "vin"
    ];

    const values = fields.map(field =>
      body[field] === undefined ? null : body[field]
    );

    await env.DB.prepare(`
      UPDATE vehicles SET
        make=COALESCE(?,make),
        model=COALESCE(?,model),
        year=COALESCE(?,year),
        price=COALESCE(?,price),
        currency=COALESCE(?,currency),
        condition=COALESCE(?,condition),
        body=COALESCE(?,body),
        transmission=COALESCE(?,transmission),
        fuel=COALESCE(?,fuel),
        mileage=COALESCE(?,mileage),
        colour=COALESCE(?,colour),
        location=COALESCE(?,location),
        status=COALESCE(?,status),
        description=COALESCE(?,description),
        vin=COALESCE(?,vin),
        updated_at=CURRENT_TIMESTAMP
      WHERE id=?
    `).bind(...values, id).run();

    return json({
      success: true,
      vehicle: await getVehicle(env.DB, id)
    });
  }

  if (
    path.startsWith("/api/admin/vehicles/") &&
    method === "DELETE"
  ) {
    const id = decodeURIComponent(path.split("/").pop());

    const images = await env.DB.prepare(
      "SELECT image_key FROM vehicle_images WHERE vehicle_id=?"
    ).bind(id).all();

    if (env.IMAGES) {
      for (const item of images.results || []) {
        await env.IMAGES.delete(item.image_key);
      }
    }

    await env.DB.prepare(
      "DELETE FROM vehicle_images WHERE vehicle_id=?"
    ).bind(id).run();

    await env.DB.prepare(
      "DELETE FROM vehicles WHERE id=?"
    ).bind(id).run();

    return json({
      success: true,
      message: "Vehicle deleted."
    });
  }

  if (
    path.match(/^\/api\/admin\/vehicles\/[^/]+\/images$/) &&
    method === "POST"
  ) {
    if (!env.IMAGES) {
      return error("R2 image storage is not configured.", 500);
    }

    const id = decodeURIComponent(path.split("/")[4]);

    const vehicle = await env.DB.prepare(
      "SELECT id FROM vehicles WHERE id=?"
    ).bind(id).first();

    if (!vehicle) return error("Vehicle not found.", 404);

    const form = await request.formData();

    const files = form.getAll("photos").filter(
      item => item instanceof File
    );

    if (!files.length || files.length > 8) {
      return error("Upload between 1 and 8 photographs.");
    }

    for (const file of files) {
      if (
        !file.type.startsWith("image/") ||
        file.size > 5 * 1024 * 1024
      ) {
        return error("Only images up to 5 MB each are allowed.");
      }
    }

    const saved = [];

    for (const file of files) {
      const ext = (file.type.split("/")[1] || "jpg")
        .replace(/[^a-z0-9]/gi, "");

      const key = id + "/" + uid() + "." + ext;

      await env.IMAGES.put(key, file.stream(), {
        httpMetadata: {
          contentType: file.type
        }
      });

      const imageId = uid();

      await env.DB.prepare(`
        INSERT INTO vehicle_images (id, vehicle_id, image_key)
        VALUES (?, ?, ?)
      `).bind(imageId, id, key).run();

      saved.push({
        id: imageId,
        url: "/images/" + encodeURIComponent(key)
      });
    }

    return json({
      success: true,
      photos: saved
    }, 201);
  }

  if (path === "/api/admin/enquiries" && method === "GET") {
    const result = await env.DB.prepare(`
      SELECT * FROM enquiries ORDER BY created_at DESC
    `).all();

    return json({
      success: true,
      enquiries: result.results || []
    });
  }

  if (
    path.startsWith("/api/admin/enquiries/") &&
    method === "PATCH"
  ) {
    const id = decodeURIComponent(path.split("/").pop());
    const body = await request.json();

    if (!enquiryStatuses.includes(body.status)) {
      return error("Invalid application status.");
    }

    await env.DB.prepare(
      "UPDATE enquiries SET status=? WHERE id=?"
    ).bind(body.status, id).run();

    return json({
      success: true,
      message: "Application updated."
    });
  }

  return error("Route not found.", 404);
}

export default {
  async fetch(request, env) {
    try {
      return await handleRequest(request, env);
    } catch (err) {
      console.error("ValueDrive API error:", err);

      return error(
        "Server error. Please try again later.",
        500
      );
    }
  }
};
