import math
import re
import secrets
from datetime import datetime
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field, field_validator, model_validator
from sqlalchemy.orm import Session

from .. import deps, models, security, signals
from ..timestamp import utc_iso
from ..database import get_db
from ..charging import curve_source, curves
from ..cloud import observations

router = APIRouter(prefix="/api/vehicles", tags=["vehicles"],
                   dependencies=[Depends(deps.current_session)])


class ElectricityPrice(BaseModel):
    """A price for chargers whose name contains the pattern."""
    pattern: str = Field(max_length=80)
    eur_kwh: float = Field(ge=0, le=5, allow_inf_nan=False)


# 17 characters, digits and capitals without I, O and Q (ISO 3779).
VIN = re.compile(r"^[A-HJ-NPR-Z0-9]{17}$")


def _vin(value: str | None) -> str | None:
    """Upper case without spaces; empty stays empty, the way to clear it."""
    if value is None:
        return None
    value = value.replace(" ", "").upper()
    if value and not VIN.match(value):
        raise ValueError("Die FIN hat 17 Zeichen, Ziffern und Grossbuchstaben ohne I, O und Q.")
    return value


class VehicleInput(BaseModel):
    """Limits with plenty of headroom: they catch typos and broken clients,
    not unusual vehicles. Zero or negative values in the driving resistance
    otherwise caused division by zero or NaN in the consumption model."""
    name: str = Field(min_length=1, max_length=120)
    battery_gross_kwh: float = Field(gt=0, le=1000, allow_inf_nan=False)
    battery_net_kwh: float = Field(gt=0, le=1000, allow_inf_nan=False)
    curb_mass_kg: float = Field(default=1800.0, gt=0, le=20000, allow_inf_nan=False)
    payload_kg: float = Field(default=150.0, ge=0, le=10000, allow_inf_nan=False)
    c_w: float = Field(default=0.28, gt=0, le=2, allow_inf_nan=False)
    frontal_area_m2: float = Field(default=2.30, gt=0, le=20, allow_inf_nan=False)
    c_rr: float = Field(default=0.010, ge=0, le=0.1, allow_inf_nan=False)
    # Top speed in km/h; None = no limit in the model.
    max_speed_kmh: float | None = Field(default=None, ge=30, le=300, allow_inf_nan=False)
    eta_drive: float = Field(default=0.88, gt=0, le=1, allow_inf_nan=False)
    eta_regen: float = Field(default=0.70, ge=0, le=1, allow_inf_nan=False)
    p_aux_w: float = Field(default=350.0, ge=0, le=20000, allow_inf_nan=False)
    heat_pump: bool = True
    reserve_soc: float = Field(default=10.0, ge=0, le=50)
    target_soc: float = Field(default=20.0, ge=0, le=100)
    max_charge_power_kw: float = Field(default=150.0, gt=0, le=1500,
                                       allow_inf_nan=False)
    connector_type: str = Field(default="CCS", max_length=40)
    # Only the shape is checked here: the set of known platforms lives in the
    # frontend (frontend/platforms/), and a new one must not need a deploy of
    # the backend.
    platform: str = Field(default="meb", pattern=r"^[a-z0-9_]{1,20}$")
    # Names or name fragments the charging plan prefers - not a hard filter.
    preferred_operators: list[Annotated[str, Field(max_length=80)]] = Field(
        default=[], max_length=50)
    # What one kilowatt hour costs. Stored on the vehicle because the price
    # depends on the contract, not on the charger - see laden/prices.py.
    electricity_price_eur_kwh: float = Field(default=0.59, ge=0, le=5)
    # [{"muster": "Ionity", "eur_kwh": 0.39}, ...]  ("muster" = pattern)
    electricity_prices: list[ElectricityPrice] = Field(default=[], max_length=50)
    # [[soc, kw], ...] - empty means "leave the curve unchanged"
    charge_curve: list[list[float]] = Field(default=[], max_length=100)
    # None leaves it unchanged: a client from before the setting must not
    # reset someone's "profile" to "auto" with every save.
    charge_curve_source: Literal["auto", "profile"] | None = None
    # None leaves it unchanged, for the same reason; "" clears it.
    vin: str | None = None

    @field_validator("vin")
    @classmethod
    def _vin_valid(cls, vin):
        return _vin(vin)

    @model_validator(mode="after")
    def _target_above_reserve(self):
        if self.target_soc < self.reserve_soc:
            raise ValueError("Ziel-Ladestand liegt unter der Reserve")
        return self

    @field_validator("charge_curve")
    @classmethod
    def _curve_valid(cls, curve):
        for entry in curve:
            if len(entry) < 2:
                continue
            soc, kw = entry[0], entry[1]
            if not (math.isfinite(soc) and math.isfinite(kw)):
                raise ValueError("Ladekurve enthält keine endliche Zahl")
            if not 0 <= soc <= 100:
                raise ValueError("Ladestand der Ladekurve liegt ausserhalb 0-100 %")
            if not 0 <= kw <= 1500:
                raise ValueError("Ladeleistung der Ladekurve liegt ausserhalb 0-1500 kW")
        return curve


def _as_dict(vehicle: models.Vehicle) -> dict:
    return {"id": vehicle.id, "name": vehicle.name,
            "battery_gross_kwh": vehicle.battery_gross_kwh,
            "battery_net_kwh": vehicle.battery_net_kwh,
            "curb_mass_kg": vehicle.curb_mass_kg,
            "payload_kg": vehicle.payload_kg,
            "c_w": vehicle.c_w, "frontal_area_m2": vehicle.frontal_area_m2,
            "c_rr": vehicle.c_rr, "max_speed_kmh": vehicle.max_speed_kmh,
            "eta_drive": vehicle.eta_drive,
            "eta_regen": vehicle.eta_regen, "p_aux_w": vehicle.p_aux_w,
            "heat_pump": vehicle.heat_pump,
            "reserve_soc": vehicle.reserve_soc, "target_soc": vehicle.target_soc,
            "max_charge_power_kw": vehicle.max_charge_power_kw,
            "connector_type": vehicle.connector_type,
            "platform": vehicle.platform,
            "vin": vehicle.vin,
            "preferred_operators": vehicle.preferred_operators or [],
            "electricity_price_eur_kwh": vehicle.electricity_price_eur_kwh,
            "electricity_prices": vehicle.electricity_prices or [],
            "correction_factor": vehicle.correction_factor,
            # What the vehicle itself reports about its battery, and when.
            # Both null as long as it has never been measured.
            "measured_capacity_kwh": vehicle.measured_capacity_kwh,
            "capacity_measured_at": utc_iso(vehicle.capacity_measured_at),
            # State of health: what the battery can do today against the
            # profile value (new). The vehicle's own figure, not an estimate
            # from charging sessions.
            "soh_percent": (round(vehicle.measured_capacity_kwh
                                  / vehicle.battery_net_kwh * 100.0, 1)
                            if vehicle.measured_capacity_kwh
                            and vehicle.battery_net_kwh else None),
            "capacity_history": [
                {"at": utc_iso(h.measured_at), "kwh": h.capacity_kwh,
                 "odometer_km": h.odometer_km}
                for h in vehicle.capacity_history[-60:]],
            # What is actually used for calculation - measured, otherwise profile.
            "capacity_kwh": vehicle.capacity_kwh,
            # Only whether one is set up, not which one. The token appears
            # in exactly one response - the one that creates it.
            "logger_active": bool(vehicle.logger_token),
            "charge_curve_source": vehicle.charge_curve_source,
            "charge_curve": [[p.soc_percent, p.kw] for p in vehicle.charge_curve]}


def _examine_curve(pairs: list[list[float]]) -> None:
    """Each state of charge may occur only once - the table has a unique
    constraint for that (vehicle_id, soc_percent). Without this check a
    duplicate state of charge does not reach the user as an understandable
    error message but as a bare database error and HTTP 500.
    """
    seen: set[float] = set()
    for entry in pairs:
        if len(entry) < 2:
            continue
        soc = float(entry[0])
        if soc in seen:
            raise HTTPException(
                400, f"Ladestand {soc:g} % kommt in der Ladekurve mehrfach vor - "
                     "jeder Ladestand darf nur eine Ladeleistung haben.")
        seen.add(soc)


def _fields(user_input: VehicleInput) -> dict:
    """The input's columns, without the curve and without unset settings."""
    exclude = {"charge_curve"}
    for optional in ("charge_curve_source", "vin"):
        if getattr(user_input, optional) is None:
            exclude.add(optional)
    fields = user_input.model_dump(exclude=exclude)
    if fields.get("vin") == "":
        fields["vin"] = None
    return fields


def _vin_free(db: Session, vin: str | None, vehicle_id: int | None) -> None:
    """One car, one vehicle: the dongle check could not tell two apart."""
    if not vin:
        return
    other = db.query(models.Vehicle).filter(models.Vehicle.vin == vin).first()
    if other is not None and other.id != vehicle_id:
        raise HTTPException(409, f"Diese FIN gehört schon zu „{other.name}“.")


def _set_curve(db: Session, vehicle: models.Vehicle,
                  pairs: list[list[float]]) -> None:
    for old in list(vehicle.charge_curve):
        db.delete(old)
    vehicle.charge_curve.clear()
    # Without this flush SQLAlchemy writes the new rows first and only then
    # the DELETEs of the old ones in the same flush - when editing a vehicle
    # that keeps the same states of charge (the normal case: only the kW
    # values change), that violates the same unique constraint as a real
    # duplicate, just invisible to _examine_curve(). The flush forces the
    # deletions into the database first.
    db.flush()
    for entry in pairs:
        if len(entry) < 2:
            continue
        vehicle.charge_curve.append(models.ChargeCurvePoint(
            soc_percent=float(entry[0]), kw=float(entry[1])))


@router.get("/templates")
def templates():
    """Starting values so nobody has to guess the c_w value and charging
    curve by hand.

    Explicitly approximations and not manufacturer data - they are adapted to
    the actual car via the correction factor.
    """
    return [{**v, "charge_curve": [list(p) for p in v["charge_curve"]]}
            for v in curves.TEMPLATES]


@router.get("")
def list_vehicles(db: Session = Depends(get_db)):
    return [_as_dict(f) for f in db.query(models.Vehicle)
            .order_by(models.Vehicle.id).all()]


@router.post("")
def create(user_input: VehicleInput, db: Session = Depends(get_db)):
    if user_input.battery_net_kwh > user_input.battery_gross_kwh:
        raise HTTPException(400, "Netto-Kapazität kann nicht über brutto liegen.")
    _examine_curve(user_input.charge_curve)
    _vin_free(db, user_input.vin, None)
    vehicle = models.Vehicle(**_fields(user_input))
    db.add(vehicle)
    db.flush()
    _set_curve(db, vehicle, user_input.charge_curve or
                  [list(p) for p in curves.TEMPLATES[0]["charge_curve"]])
    db.commit()
    return _as_dict(vehicle)


@router.put("/{vehicle_id}")
def change(vehicle_id: int, user_input: VehicleInput,
            db: Session = Depends(get_db)):
    vehicle = db.get(models.Vehicle, vehicle_id)
    if not vehicle:
        raise HTTPException(404, "Fahrzeug nicht gefunden.")
    if user_input.battery_net_kwh > user_input.battery_gross_kwh:
        raise HTTPException(400, "Netto-Kapazität kann nicht über brutto liegen.")
    if user_input.charge_curve:
        _examine_curve(user_input.charge_curve)
    _vin_free(db, user_input.vin, vehicle_id)
    for field, value in _fields(user_input).items():
        setattr(vehicle, field, value)
    if user_input.charge_curve:
        _set_curve(db, vehicle, user_input.charge_curve)
    db.commit()
    return _as_dict(vehicle)


class VinInput(BaseModel):
    vin: str

    @field_validator("vin")
    @classmethod
    def _vin_valid(cls, vin):
        return _vin(vin)


@router.put("/{vehicle_id}/vin")
def set_vin(vehicle_id: int, user_input: VinInput, db: Session = Depends(get_db)):
    """The VIN alone: the app stores what the dongle read, without sending
    (and possibly overwriting) the rest of the vehicle."""
    vehicle = db.get(models.Vehicle, vehicle_id)
    if not vehicle:
        raise HTTPException(404, "Fahrzeug nicht gefunden.")
    _vin_free(db, user_input.vin, vehicle_id)
    vehicle.vin = user_input.vin or None
    db.commit()
    return _as_dict(vehicle)


@router.get("/{vehicle_id}/charge-curve")
def charge_curve(vehicle_id: int, db: Session = Depends(get_db)):
    """The curve the planner uses, where it comes from, and both candidates:
    the envelope of the logbook's DC charges and the profile curve."""
    vehicle = db.get(models.Vehicle, vehicle_id)
    if not vehicle:
        raise HTTPException(404, "Fahrzeug nicht gefunden.")
    curve, info = curve_source.effective_curve(db, vehicle)
    return {**info, "curve": [list(p) for p in curve],
            "measured": [list(p) for p in info["measured"]],
            "profile": [list(p) for p in info["profile"]]}


# How far back /signals looks: recent enough to say what the car delivers
# now, deep enough that a value read every few minutes is among it.
SIGNAL_SAMPLE = {"live_points": 2000, "snapshots": 500, "logbook": 500}


@router.get("/{vehicle_id}/signals")
def vehicle_signals(vehicle_id: int, db: Session = Depends(get_db)):
    """Per catalog signal: seen for this vehicle or not, when last, and from
    which sources (jolt's live points, cloud snapshots, the logbook)."""
    if db.get(models.Vehicle, vehicle_id) is None:
        raise HTTPException(404, "Fahrzeug nicht gefunden.")
    last: dict[str, dict[str, datetime]] = {}

    def note(name: str, source: str, at: datetime) -> None:
        if name in signals.BY_NAME:
            by_source = last.setdefault(name, {})
            by_source[source] = max(at, by_source.get(source, at))

    points = (db.query(models.LivePoint)
              .join(models.LiveSession, models.LivePoint.session_id == models.LiveSession.id)
              .join(models.Trip, models.LiveSession.trip_id == models.Trip.id)
              .filter(models.Trip.vehicle_id == vehicle_id,
                      models.LiveSession.simulated.is_(False))
              .order_by(models.LivePoint.timestamp.desc())
              .limit(SIGNAL_SAMPLE["live_points"]))
    for point in points:
        for name in observations.live_values(point):
            note(name, "jolt", point.timestamp)
    snapshots = (db.query(models.VehicleSnapshot)
                 .filter_by(vehicle_id=vehicle_id)
                 .order_by(models.VehicleSnapshot.captured_at.desc())
                 .limit(SIGNAL_SAMPLE["snapshots"]))
    for row in snapshots:
        for name in observations.snapshot_values(row):
            note(name, row.source, row.captured_at)
    for model, columns in ((models.VehicleDrive, (("odometer_km", "odo_start"),
                                                  ("soc_pct", "soc_start"))),
                           (models.VehicleCharge, (("soc_pct", "soc_start"),
                                                   ("charge_power_kw", "max_power_kw"),
                                                   ("charge_type", "charge_type")))):
        rows = (db.query(model).filter_by(vehicle_id=vehicle_id)
                .order_by(model.ended_at.desc()).limit(SIGNAL_SAMPLE["logbook"]))
        for row in rows:
            for name, column in columns:
                if getattr(row, column) is not None:
                    for source in row.sources:
                        note(name, source, row.ended_at)
    out = []
    for signal in signals.SIGNALS:
        by_source = last.get(signal.name, {})
        out.append({"name": signal.name, "label": signal.label, "unit": signal.unit,
                    "tier": signal.tier, "meaning": signal.meaning,
                    "seen": bool(by_source),
                    "last_at": utc_iso(max(by_source.values())) if by_source else None,
                    "sources": [{"id": s, "label": signals.SOURCE_LABELS.get(s, s)}
                                for s in sorted(by_source)]})
    return {"signals": out,
            "missing_required": [s["name"] for s in out
                                 if s["tier"] == "required" and not s["seen"]]}


@router.post("/{vehicle_id}/logger-token")
def renew_logger_token(vehicle_id: int, db: Session = Depends(get_db)):
    """Create a new logger token - and thereby invalidate the old one.

    The token is the key that lets a device in the car report measurement
    points (`POST /api/live/report`). It appears **only in this one
    response**; afterwards it cannot be retrieved from the UI. Whoever loses
    it creates a new one - that costs nothing except re-entering it in the
    logger, and it keeps up the habit of not dragging a secret along in
    every list response.
    """
    vehicle = db.get(models.Vehicle, vehicle_id)
    if not vehicle:
        raise HTTPException(404, "Fahrzeug nicht gefunden.")
    token = secrets.token_urlsafe(32)
    vehicle.logger_token = security.token_hash(token)
    db.commit()
    return {"logger_token": token,
            "hint": "Dieses Token wird nur einmal angezeigt."}


@router.delete("/{vehicle_id}/logger-token")
def delete_logger_token(vehicle_id: int, db: Session = Depends(get_db)):
    """Deregister the logger. Nothing is accepted from it afterwards."""
    vehicle = db.get(models.Vehicle, vehicle_id)
    if not vehicle:
        raise HTTPException(404, "Fahrzeug nicht gefunden.")
    vehicle.logger_token = None
    db.commit()
    return {"ok": True}


@router.delete("/{vehicle_id}")
def remove(vehicle_id: int, db: Session = Depends(get_db)):
    vehicle = db.get(models.Vehicle, vehicle_id)
    if not vehicle:
        raise HTTPException(404, "Fahrzeug nicht gefunden.")
    if (db.query(models.Trip).filter_by(vehicle_id=vehicle_id).first()
            or db.query(models.VehicleDrive).filter_by(vehicle_id=vehicle_id).first()
            or db.query(models.VehicleCharge).filter_by(vehicle_id=vehicle_id).first()):
        raise HTTPException(409, "Zu diesem Fahrzeug gibt es noch Fahrten oder Ladungen.")
    db.delete(vehicle)
    db.commit()
    return {"ok": True}
