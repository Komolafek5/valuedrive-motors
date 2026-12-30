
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

async function initializeDB(db) {
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS vehicles (
      id TEXT PRIMARY KEY,
      make TEXT NOT NULL,
      model TEXT NOT NULL,
      year INTEGER,
      price REAL NOT NULL,
      condition TEXT NOT NULL DEFAULT 'Used',
      body TEXT,
      transmission TEXT,
      fuel TEXT,
      mileage TEXT,
      colour TEXT,
      location TEXT,
      status TEXT NOT NULL DEFAULT 'Available',
      description TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    )`),

    db.prepare(`CREATE TABLE IF NOT EXISTS vehicle_images (
      id TEXT PRIMARY KEY,
      vehicle_id TEXT NOT NULL,
      image_key TEXT NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )`),

    db.prepare(`CREATE TABLE IF NOT EXISTS enquiries (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT,
      phone TEXT,
      country TEXT,
      vehicle_id TEXT,
      vehicle TEXT,
      message TEXT,
      status TEXT DEFAULT 'New',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )`)
  ]);
}

function authorized(request, env) {
  const header = request.headers.get("Authorization") || "";

  return !!env.ADMIN_TOKEN &&
    header === "Bearer " + env.ADMIN_TOKEN;
}

function requireAdmin(request, env) {
  if (!authorized(request, env)) {
    return error("Unauthorized. Please log in.", 401);
  }

  return null;
}

async function getImages(db, vehicleId) {
  const result = await db.prepare(
    "SELECT id,image_key FROM vehicle_images WHERE vehicle_id=?"
  ).bind(vehicleId).all();

  return (result.results || []).map(image => ({
    id: image.id,
    url: "/images/" + encodeURIComponent(image.image_key)
  }));
}

async function getVehicle(db, id) {
  const vehicle = await db.prepare(
    "SELECT * FROM vehicles WHERE id=?"
  ).bind(id).first();

  if (!vehicle) return null;

  vehicle.photos = await getImages(db, id);

  return vehicle;
}

async function listVehicles(db, includeSold = false) {
  const query = includeSold
    ? "SELECT * FROM vehicles ORDER BY created_at DESC"
    : "SELECT * FROM vehicles WHERE status='Available' ORDER BY created_at DESC";

  const result = await db.prepare(query).all();

  return await Promise.all(
    (result.results || []).map(async vehicle => ({
      ...vehicle,
      photos: await getImages(db, vehicle.id)
    }))
  );
}

async function createVehicle(body, db) {
  if (!body.make || !body.model || body.price === undefined) {
    return error("Make, model and price are required.");
  }

  if (body.status && !validStatuses.includes(body.status)) {
    return error("Invalid vehicle status.");
  }

  if (body.condition && !validConditions.includes(body.condition)) {
    return error("Condition must be New or Used.");
  }

  const id = uid();

  await db.prepare(`
    INSERT INTO vehicles
    (id,make,model,year,price,condition,body,transmission,
     fuel,mileage,colour,location,status,description)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).bind(
    id,
    String(body.make).slice(0, 100),
    String(body.model).slice(0, 100),
    Number(body.year) || null,
    Number(body.price),
    body.condition || "Used",
    body.body || "",
    body.transmission || "",
    body.fuel || "",
    body.mileage || "",
    body.colour || "",
    body.location || "",
    body.status || "Available",
    body.description || ""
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

  // Handle browser preflight requests.
  if (method === "OPTIONS") {
    return new Response(null, { headers: cors });
  }

  // IMPORTANT: SERVE THE WEBSITE BEFORE CHECKING THE DATABASE.
  // This allows visitors to access public/index.html and admin.html.
  if (
    !path.startsWith("/api/") &&
    !path.startsWith("/images/")
  ) {
    if (!env.ASSETS) {
      return new Response(
        "Website assets binding ASSETS is missing. Check wrangler.jsonc.",
        {
          status: 500,
          headers: { "Content-Type": "text/plain" }
        }
      );
    }

    return env.ASSETS.fetch(request);
  }

  // Database is required for API requests.
  if (!env.DB) {
    return error("D1 database binding DB is missing.", 500);
  }

  await initializeDB(env.DB);

  // ADMIN LOGIN
  if (path === "/api/admin/login" && method === "POST") {
    const body = await request.json();

    if (
      !env.ADMIN_USERNAME ||
      !env.ADMIN_PASSWORD ||
      !env.ADMIN_TOKEN
    ) {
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

  // PUBLIC VEHICLE PHOTOGRAPHS
  if (path.startsWith("/images/") && method === "GET") {
    if (!env.IMAGES) {
      return error("Image storage is not configured.", 500);
    }

    let key;

    try {
      key = decodeURIComponent(path.slice(8));
    } catch {
      return error("Invalid image address.", 400);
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

  // PUBLIC VEHICLE INVENTORY
  if (path === "/api/homes" || path === "/api/vehicles") {
    if (method === "GET") {
      return json({
        success: true,
        vehicles: await listVehicles(env.DB)
      });
    }

    if (method === "POST") {
      const denied = requireAdmin(request, env);
      if (denied) return denied;

      const body = await request.json();

      return createVehicle(body, env.DB);
    }
  }

  // PUBLIC SINGLE VEHICLE
  if (
    (
      path.startsWith("/api/homes/") ||
      path.startsWith("/api/vehicles/")
    ) &&
    method === "GET"
  ) {
    const id = decodeURIComponent(path.split("/").pop());
    const vehicle = await getVehicle(env.DB, id);

    if (!vehicle || vehicle.status !== "Available") {
      return error("Vehicle not found.", 404);
    }

    return json({
      success: true,
      vehicle
    });
  }

  // CUSTOMER ENQUIRY
  if (path === "/api/enquiries" && method === "POST") {
    const body = await request.json();

    if (!body.name || !body.phone) {
      return error("Name and phone number are required.");
    }

    const id = "VD-" + new Date().getFullYear() + "-" +
      crypto.randomUUID().slice(0, 8).toUpperCase();

    await env.DB.prepare(`
      INSERT INTO enquiries
      (id,name,email,phone,country,vehicle_id,vehicle,message)
      VALUES (?,?,?,?,?,?,?,?)
    `).bind(
      id,
      String(body.name).slice(0, 120),
      String(body.email || "").slice(0, 150),
      String(body.phone).slice(0, 50),
      String(body.country || "").slice(0, 100),
      String(body.vehicle_id || "").slice(0, 100),
      String(body.vehicle || "").slice(0, 200),
      String(body.message || "").slice(0, 3000)
    ).run();

    return json({
      success: true,
      reference: id,
      message: "Your enquiry has been received."
    }, 201);
  }

  // ALL ADMIN ROUTES REQUIRE AUTHENTICATION
  if (path.startsWith("/api/admin/")) {
    const denied = requireAdmin(request, env);
    if (denied) return denied;
  }

  // ADMIN VEHICLE INVENTORY
  if (path === "/api/admin/vehicles" && method === "GET") {
    return json({
      success: true,
      vehicles: await listVehicles(env.DB, true)
    });
  }

  // ADMIN DASHBOARD STATISTICS
  if (path === "/api/admin/statistics" && method === "GET") {
    const totals = await env.DB.prepare(`
      SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN status='Available' THEN 1 ELSE 0 END) AS available,
      SUM(CASE WHEN status='Sold' THEN 1 ELSE 0 END) AS sold
      FROM vehicles
    `).first();

    const enquiries = await env.DB.prepare(
      "SELECT COUNT(*) AS total FROM enquiries"
    ).first();

    return json({
      success: true,
      vehicles: totals,
      enquiries: enquiries.total
    });
  }

  // ADD VEHICLE
  if (path === "/api/admin/vehicles" && method === "POST") {
    const body = await request.json();

    return createVehicle(body, env.DB);
  }

  // UPDATE VEHICLE
  if (
    path.startsWith("/api/admin/vehicles/") &&
    method === "PUT"
  ) {
    const id = decodeURIComponent(path.split("/").pop());
    const body = await request.json();

    const existing = await env.DB.prepare(
      "SELECT id FROM vehicles WHERE id=?"
    ).bind(id).first();

    if (!existing) {
      return error("Vehicle not found.", 404);
    }

    if (body.status && !validStatuses.includes(body.status)) {
      return error("Invalid vehicle status.");
    }

    if (body.condition && !validConditions.includes(body.condition)) {
      return error("Condition must be New or Used.");
    }

    const fields = [
      "make", "model", "year", "price", "condition", "body",
      "transmission", "fuel", "mileage", "colour", "location",
      "status", "description"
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
      condition=COALESCE(?,condition),
      body=COALESCE(?,body),
      transmission=COALESCE(?,transmission),
      fuel=COALESCE(?,fuel),
      mileage=COALESCE(?,mileage),
      colour=COALESCE(?,colour),
      location=COALESCE(?,location),
      status=COALESCE(?,status),
      description=COALESCE(?,description),
      updated_at=CURRENT_TIMESTAMP
      WHERE id=?
    `).bind(...values, id).run();

    return json({
      success: true,
      vehicle: await getVehicle(env.DB, id)
    });
  }

  // DELETE VEHICLE
  if (
    path.startsWith("/api/admin/vehicles/") &&
    method === "DELETE"
  ) {
    const id = decodeURIComponent(path.split("/").pop());

    if (env.IMAGES) {
      const images = await env.DB.prepare(
        "SELECT image_key FROM vehicle_images WHERE vehicle_id=?"
      ).bind(id).all();

      for (const image of images.results || []) {
        await env.IMAGES.delete(image.image_key);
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

  // UPLOAD VEHICLE PHOTOS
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

    if (!vehicle) {
      return error("Vehicle not found.", 404);
    }

    const form = await request.formData();

    const files = form.getAll("photos").filter(
      x => x instanceof File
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
      const extension = file.type.split("/")[1]
        .replace(/[^a-z0-9]/gi, "");

      const key = id + "/" + uid() + "." + extension;

      await env.IMAGES.put(key, file.stream(), {
        httpMetadata: {
          contentType: file.type
        }
      });

      const imageId = uid();

      await env.DB.prepare(`
        INSERT INTO vehicle_images (id,vehicle_id,image_key)
        VALUES (?,?,?)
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

  // ADMIN ENQUIRIES
  if (path === "/api/admin/enquiries" && method === "GET") {
    const result = await env.DB.prepare(
      "SELECT * FROM enquiries ORDER BY created_at DESC"
    ).all();

    return json({
      success: true,
      enquiries: result.results || []
    });
  }

  // UPDATE ENQUIRY STATUS
  if (
    path.startsWith("/api/admin/enquiries/") &&
    method === "PATCH"
  ) {
    const id = decodeURIComponent(path.split("/").pop());
    const body = await request.json();

    const allowed = ["New", "Contacted", "Completed"];

    if (!allowed.includes(body.status)) {
      return error("Invalid enquiry status.");
    }

    await env.DB.prepare(
      "UPDATE enquiries SET status=? WHERE id=?"
    ).bind(body.status, id).run();

    return json({
      success: true,
      message: "Enquiry updated."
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
