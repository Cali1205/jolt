/* Platform profile VW MEB: what jolt reads from the vehicle, as a table, not
 * as a program.
 *
 * A platform profile is everything about a vehicle family that the dongle
 * code must not know: how the ELM327 is set up, which control units exist,
 * which requests they answer, and how the charge level is converted. One
 * file per platform lives in `frontend/platforms/` and registers itself in
 * `window.joltPlatforms`; the vehicle chooses one (`platform` on the
 * vehicle), `obd-core.js` runs it. A new platform is a new file plus a
 * script tag - no code in `obd-core.js`.
 *
 * ===================================================================
 * What a profile has
 * ===================================================================
 *
 *   id         Registry key and the value stored on the vehicle. Lower
 *              case, `[a-z0-9_]{1,20}` - the backend checks that shape.
 *   title      What the vehicle form shows in the platform choice.
 *   handshake  The AT commands, in order, that set the dongle up for this
 *              platform. Run on every connect.
 *   protocol   The base `ATSP` number. After a query that switched the
 *              protocol for one address (`trace_log`), the session returns
 *              to it.
 *   soc        How the raw value of the row `soc_raw` becomes a charge
 *              level: `bms(raw)` gives percent as the battery reports it,
 *              `hmi(bms)` the percent the dashboard shows. `hmi` is
 *              optional and defaults to the `bms` value.
 *   addresses  The control units, see below.
 *   vals       The readings, see below.
 *   vin        Optional: where the platform answers with the VIN, as
 *              `[{ address, did }]`, tried in order before the standard
 *              `0902` (`readVin` in `obd-core.js`).
 *
 * Names are the contract between a profile and the rest of the app
 * (`soc_raw`, `speed_kmh`, `outside_temp_c`, `odometer_km`, `aux12_v`, ...):
 * a profile may offer fewer readings, but must use the same name for the
 * same quantity. The charge level is `soc_raw` on every platform and the
 * only `required` row.
 *
 *
 * Previously every conversion stood as its own JavaScript function in
 * `obd-core.js`. Whoever wanted to add a data identifier had to write
 * code there; whoever wanted to correct a byte position had to read it.
 * Here both are one line with named fields - and the fields are exactly
 * the quantities that stand next to it in the MEB references anyway.
 *
 * A JS file and not a .json: it is the same table, just with comments.
 * And those carry here what would otherwise be lost - where a formula
 * comes from, which one is confirmed at the vehicle and which was
 * guessed. Besides, it loads through a script tag, without `obd-core.js`
 * having to wait for a `fetch` that runs into a dead spot on the way.
 *
 * ===================================================================
 * How a row is read
 * ===================================================================
 *
 * The payload bytes are cut from the control unit's response - that is
 * everything after the acknowledgement (`62` + the two bytes of the data
 * identifier). `b[0]` is thus the first byte **after** the
 * acknowledgement. From that:
 *
 *     raw   = the bytes `downhill` to `downhill + len_total - 1`, most
 *             significant first
 *     raw  &= mask                        (if given)
 *     val   = (raw + pre_offset) / divider * factor + offset
 *     val   = |val|                       (if amount)
 *     val   = null if val < min or val > max
 *
 * If the bytes do not reach to `downhill + len_total`, the result is
 * null - the row then stays empty instead of inventing a number.
 *
 * ===================================================================
 * The fields
 * ===================================================================
 *
 * Mandatory per entry:
 *
 *   name       Key in the raw values, e.g. "soc_raw". Changing it means
 *              changing the recording - old trips know the old name.
 *   title      What it is called in the UI.
 *   did        Data identifier as it goes out: "22" + parameter,
 *              e.g. "22028C".
 *   address    Name of an entry from `addresses` further below.
 *   downhill   First payload byte, 0-based.
 *   len_total  Number of bytes, most significant first.
 *
 * Optional, with default:
 *
 *   unit       null means: no unit.                  (default null)
 *   put        Decimal places in the display.        (default 1)
 *   divider    Divide by this number.                (default 1)
 *   factor     Multiply by this.                     (default 1)
 *   offset     Add afterwards, e.g. -40 for °C.      (default 0)
 *   pre_offset Add before dividing.                  (default 0)
 *   sign       true: two's complement instead of unsigned. (default false)
 *   amount     true: take the absolute value.        (default false)
 *   mask       Bit mask on the raw value, e.g. 1.    (default: none)
 *   min, max   Plausibility bounds; outside them the value counts as
 *              unusable and becomes null.
 *   required   true: Without this value the whole round is discarded.
 *              Exactly one entry has this - the charge level
 *              `soc_raw`. (default false)
 *   rarely     Query only every n-th round. 0 means every one. (default 0)
 *   also       Further values from the **same** response, as a list. Each
 *              entry in it knows the same fields except `did`,
 *              `address`, `required` and `rarely` - those come from the
 *              main value, because it is the same query.
 *
 * `pre_offset` and `offset` are two fields and not one, because both
 * orders really occur: the battery current is
 * `(raw - 150000) / 100`, the battery temperature `raw / 2 - 40`. Whoever
 * mixes them up gets numbers that look plausible and are wrong.
 */
(window.joltPlatforms = window.joltPlatforms || {}).meb = {
  id: "meb",
  title: "VW MEB (ID.3, ID.4, ID.5, ID.7, ID.Buzz, Enyaq, Born, Q4 e-tron)",

  /* The handshake - **confirmed at the vehicle** on 26.08.2026 on an
   * ID.Buzz with a Vgate iCar Pro 2S (ELM327 v2.3).
   *
   * The MEB speaks diagnostics over 29-bit identifiers, not over the short
   * 11-bit addresses of emissions diagnostics. Nothing answered on
   * 7E0/7E2/7E5/7E6, and not because the control units were silent, but
   * because the question was asked in the wrong address form.
   *
   * The basis comes from our own Android logger
   * (Cali1205/OBD2_Logger_Kotlin, core/Obd2.kt, `vwPre`). One thing had to
   * be corrected, and it was the difference between NO DATA and an answer:
   *
   *   The logger sets `ATCP17` **and** gives `ATSH17FC007B` the full
   *   address. These are mutually exclusive. `ATCP` sets the upper five
   *   bits of the 29-bit identifier, `ATSH` supplies the lower 24 - which
   *   is exactly why `ATCP` exists at all. 0x17FC007B breaks down into
   *   0x17 on top and 0xFC007B below, so the correct command is
   *   `ATSHFC007B`. The ELM acknowledges the long form with OK, but then
   *   sends on a different identifier.
   *
   * Also `ATCAF1` instead of `ATCAF0`: with formatting switched off, the
   * ISO-TP length byte would have to be put into the command by hand
   * (`0322028C`). Automatic is less error-prone and handles multi-part
   * responses right away.
   *
   * `ATH1` leaves the sender identifier in the response. One more byte to
   * read costs nothing and, when in doubt, answers the question *who*
   * replied - while searching, that was the most useful line of all.
   *
   * Confirmed response to 22028C:  17FE007B 04 62028C B4 */
  handshake: [
    "ATZ", "ATE0", "ATL0", "ATS0", "ATH1",
    "ATSP7", "ATCP17", "ATCAF1", "ATST FF",
    "ATSHFC007B", "ATCRA17FE007B",
  ],
  protocol: "7",

  // UDS identifier F190 is the VIN on every VW control unit. Not yet read
  // at our car; the standard 0902 follows if it does not answer.
  vin: [{ address: "BMS", did: "22F190" }],

  /* From the raw byte (`soc_raw`) to the two charge levels.
   *
   * The response to 22028C looks like this: `17FE007B 04 62028C B4` - the
   * sender identifier (because of ATH1), the ISO-TP length byte, the
   * acknowledgement `62` = `22` + `40`, the data identifier, then a single
   * payload byte.
   *
   * Two numbers follow from this byte, and mixing them up is the most
   * dangerous mistake at this spot:
   *
   *   SoC(BMS) = raw value / 2.5
   *   SoC(HMI) = SoC(BMS) * 51/46 - 6.4
   *
   * The BMS value is the gross charge level of the battery. The display in
   * the car does not show it - it converts it to the usable window, which
   * leaves a buffer at the top and bottom (computationally: 0 % display at
   * 5.8 % gross, 100 % display at 96 % gross).
   *
   * Confirmed at the vehicle: raw value 0xB4 = 180 gives 72.0 % gross and
   * 73.4 % display - the car showed 74 %. With the divisor 2.55, as our own
   * Android logger uses it, 71.9 % would result and the calculation would
   * not work out. The divisor is 2.5.
   *
   * **jolt needs the HMI value.** `reserve_soc` and `target_soc` are meant
   * for the display value, and that is a good one and a half points above
   * the gross value here. Whoever reports the wrong one sets the reserve
   * too optimistically - and exactly at the lower end, where it counts. */
  soc: {
    bms: (raw) => raw / 2.5,
    hmi: (bms) => Math.min(100, Math.max(0, bms * 51 / 46 - 6.4)),
  },

  /* ===================================================================
   * Target addresses
   * ===================================================================
   *
   * An address consists of three parts, and the third is easily forgotten:
   * `cp` are the upper five bits of the 29-bit identifier, `sh` the lower
   * 24. For the battery management (0x17FC007B) cp = 17; for the climate
   * control unit (0x00000746) it is 00. Whoever leaves cp in place sends to
   * a completely different identifier and gets NO DATA - exactly the error
   * that held up the search for the charge level.
   *
   *   cp         upper five bits of the 29-bit identifier (ATCP). Optional:
   *              only 29-bit platforms set it, otherwise ATCP is skipped.
   *   sh         send address (ATSH)
   *   cra        receive filter (ATCRA). Optional: without it the bare
   *              ATCRA resets the filter and any control unit may answer.
   *   fcsh       optional: header for flow control on long responses
   *   trace_log  optional: ATSP number to switch to for this query. Only
   *              needed for 11-bit control units.
   */
  addresses: {
    BMS: { cp: "17", sh: "FC007B", cra: "17FE007B", fcsh: "17FC007B" },

    /* The climate control unit sits on an **11-bit identifier**, not on a
     * 29-bit one like everything else.
     *
     * 0x746 (request) and 0x7B0 (response) fit into eleven bits - that is
     * VW's classic diagnostic scheme. 0x17FC007B, where battery and vehicle
     * answer, fits only into 29. The handshake sets `ATSP7`, i.e.
     * exclusively 29 bit; a request to 0x00000746 therefore goes out as a
     * 29-bit frame, and the climate unit does not listen to that.
     *
     * That explains the finding from the third test drive: outside and
     * inside temperature were missing in **all** 77 rounds, while everything
     * on 0x17FC.... arrived 100 %. Address and conversion agree with the MEB
     * reference from spot2000 - it is the frame width.
     *
     * Unverified at the vehicle: it follows from the addresses, not from a
     * measurement. That is why these values sit behind `rarely` and drop out
     * for the session after a failure. */
    CLIMATE: { cp: "00", sh: "746", cra: "7B0", fcsh: "746", trace_log: "6" },

    /* The battery management on the 11-bit side. The same switching as with
     * the climate unit - it answers on 0x77A, not on 0x17FE007B. */
    AKKU11: { cp: "00", sh: "710", cra: "77A", fcsh: "710", trace_log: "6" },

    // Vehicle control unit: odometer and - the actual find - the power of the
    // auxiliary consumers as a ready-made number.
    VEHICLE: { cp: "17", sh: "FC0076", cra: "17FE0076", fcsh: "17FC0076" },

    // The DC/DC converter feeds the 12 V network from the high-voltage battery.
    DCDC: { cp: "17", sh: "FC00B9", cra: "17FE00B9", fcsh: "17FC00B9" },

    // The on-board AC charger, on the 11-bit side like the climate unit.
    CHARGER: { cp: "00", sh: "744", cra: "7AE", fcsh: "744", trace_log: "6" },

    // Telematics / OCU: vehicle GPS (DID 222430). Stays on the base 29-bit
    // ATSP7 protocol (avoids the ATSP6 protocol switch of 11-bit 767).
    OCU: { cp: "17", sh: "FC00BA", cra: "17FE00BA", fcsh: "17FC00BA" },
  },

  /* ===================================================================
   * The readings
   * ===================================================================
   *
   * The data identifiers come from spot2000's MEB list and from our own
   * Android logger; confirmed at the vehicle so far is only `028C`. The
   * others are in without `required` - if one fails, the recording carries
   * on instead of failing over a side issue.
   *
   * The order is not arbitrary: reading goes from top to bottom, and a
   * change of target address costs a round trip over the serial link.
   * Values on the same address therefore belong together, and whatever
   * needs a protocol switch stands at the very bottom - if that goes
   * wrong, the mandatory values of this round have long been read.
   */
  vals: [

    /* Vehicle's own GPS position from the OCU (two 14-byte null-padded
     * ISO-8859-1 DMS strings plus two trailing bytes, e.g. 9°10'50.2"E and
     * 48°46'33.6"N). Read every round so vehicle-GPS mode gets a fresh fix
     * on every measurement point. First in the round, so the car fix lies close
     * to the phone fix; no extra address switch (the round ends elsewhere anyway). */
    { name: "gps_lat", title: "Breitengrad (Auto)", unit: "°", put: 6,
      did: "222430", address: "OCU", decode: "gps_lat",
      also: [
        { name: "gps_lon", title: "Längengrad (Auto)", unit: "°", put: 6,
          decode: "gps_lon" },
      ] },

    { name: "soc_raw", title: "Rohwert SoC", unit: null, put: 0,
      did: "22028C", address: "BMS", required: true,
      downhill: 0, len_total: 1 },

    { name: "voltage_v", title: "Spannung", unit: "V", put: 1,
      did: "221E3B", address: "BMS",
      downhill: 0, len_total: 2, divider: 4 },

    /* Battery current.
     *
     * I had switched this to the WiCAN formula - five bytes from B5 and
     * reversed sign. That was wrong. Two independent sources agree on four
     * bytes from the first data byte and `(raw value - 150000)/100`: the MEB
     * list from spot2000 and codingABI's ESP32 logger, whose buffer index
     * demonstrably starts at the first byte after the acknowledgement - that
     * is, exactly at our b[0].
     *
     * Why the value did not arrive anyway is therefore **not** settled -
     * the formula was not it, at any rate. */
    { name: "current_a", title: "Strom", unit: "A", put: 1,
      did: "221E3D", address: "BMS",
      downhill: 0, len_total: 4, pre_offset: -150000, divider: 100 },

    /* The vehicle's energy counters - the most accurate consumption meter
     * there is here.
     *
     * They count over the lifetime what has gone into and out of the
     * battery. For consumption, not their reading counts but their
     * **difference** over a stretch of the trip - and that is more accurate
     * by orders of magnitude than anything else:
     *
     *     Charge level      step 0.44 pp  =  339 Wh
     *     Discharge counter step 1/8583   =  0.117 Wh
     *
     * Almost three thousand times finer. That turns a bar per minute from
     * noise into a measurement: what a minute at sixty km/h costs is about
     * 0.25 kWh - with the charge level 136 % error, here 0.05 %.
     *
     * Byte position and divisor come from codingABI's ESP32 logger
     * (`readAndSendHVTotalChargeDischarge`); spot2000 names the same
     * divisor. The response spans several frames - without flow control and
     * reassembly it did not arrive at all.
     *
     * **Signed.** The discharge counter comes as a negative number -
     * measured at the vehicle 0xF7141E0D. Read as an unsigned 32-bit number
     * that is 4.15 billion and thus 482 961 kWh; as a signed one -17 438.6,
     * and that is the right value. It was noticed by the cross-comparison of
     * the check page: 810 kWh/100 km lifetime consumption instead of the
     * expected 12 to 40.
     *
     * `also` fetches the charge counter from the same bytes, instead of
     * making the query a second time - a multi-frame response costs time. */
    { name: "discharge_kwh", title: "Entladen gesamt", unit: "kWh",
      put: 2, did: "221E32", address: "BMS",
      downhill: 12, len_total: 4, sign: true, divider: 8583.07, amount: true,
      also: [
        { name: "charged_kwh", title: "Geladen gesamt", unit: "kWh",
          put: 2, downhill: 8, len_total: 4, divider: 8583.07 },
      ] },

    { name: "charge_limit_a", title: "Ladegrenze", unit: "A", put: 0,
      did: "221E1B", address: "BMS",
      downhill: 0, len_total: 2, divider: 5 },

    { name: "mode", title: "Betriebsart", unit: null, put: 0,
      did: "227448", address: "BMS",
      downhill: 0, len_total: 1 },

    /* The current of the *battery* heater - not the cabin heater, as it was
     * once taken for. It sat at 0 A on all drives (battery 12-16 degrees),
     * while the auxiliary consumers followed the cold. The cabin heating is
     * derived from `aux_load_kw` and the DC/DC power (live.js, display.js).
     * Times pack voltage this gives what the battery heater draws. */
    // `max`: one drive delivered 63.5 A (22 kW at 350 V) at 2 kW of auxiliary
    // load - a garbled byte. The PTC element of the MEB draws 7 kW at most.
    { name: "ptc_current_a", title: "Batterieheizung", unit: "A", put: 1,
      did: "221620", address: "BMS",
      downhill: 0, len_total: 1, divider: 4, min: 0, max: 40 },

    { name: "speed_kmh", title: "Tempo", unit: "km/h", put: 0,
      did: "22F40D", address: "BMS",
      downhill: 0, len_total: 1 },

    /* **Auxiliary consumers as a ready-made number.** Everything except the
     * drive - heating, A/C, control units, 12 V network - in kW, directly
     * from the control unit.
     *
     * Previously this was measured at standstill and extrapolated in
     * between: when the car stands, the pack power is that of the auxiliary
     * consumers. That was a usable approximation, but an approximation
     * nonetheless - it held only as long as nothing changed at the heater,
     * and not at all while driving. A measured value beats any
     * approximation. */
    { name: "aux_load_kw", title: "Nebenverbraucher", unit: "kW",
      put: 2, did: "220364", address: "VEHICLE",
      downhill: 0, len_total: 2, divider: 10 },

    /* The odometer - every round, and directly after the auxiliary
     * consumers.
     *
     * It used to stand at the end of the list with `rarely: 20`, so at the
     * 30-second cycle it was read only every ten minutes. On the first test
     * drives exactly **one** value arrived as a result - and from one value
     * no distance can be formed.
     *
     * Reading it more often costs nothing here except the query itself: it
     * sits on the same target address as the auxiliary consumers, which are
     * due every round anyway. The address change, because of which it was
     * made rare, thus does not occur in the first place.
     *
     * The resolution is one kilometre. For the distance share of a single
     * round that is too coarse, for the total distance of a trip exactly
     * right - and that is what matters. */
    { name: "odometer_km", title: "Kilometerstand", unit: "km", put: 0,
      did: "22295A", address: "VEHICLE",
      downhill: 0, len_total: 3 },

    { name: "dcdc_current_a", title: "DC/DC-Strom", unit: "A", put: 1,
      did: "22465B", address: "DCDC", rarely: 10,
      downhill: 0, len_total: 2, divider: 16 },

    /* The usable capacity of the battery, as the vehicle knows it.
     *
     * Interesting because it falls over the years - and because every
     * consumption calculated from the charge level stands and falls with it.
     * The value in the vehicle profile is a brochure figure; this one is
     * measured.
     *
     * **The conversion is not documented.** The MEB reference lists the
     * parameter with "equation missing"; known are only the unit (Wh), the
     * address and that the response has four payload bytes. What is assumed
     * is therefore the obvious thing - the 32-bit value in watt hours.
     * codingABI computes `buffer2unsignedLong() / 1310.77 / 1000`, i.e.
     * together divided by 1 310 770; WiCAN's `[B4:B5] * 50` is the same
     * formula, merely shortened to the upper two bytes. Four bytes are
     * finer.
     *
     * `min`/`max` hold the result against a plausibility bound: a car
     * battery has between 10 and 200 kWh. If the value falls out, the
     * assumption is wrong, and the row stays empty instead of inventing a
     * number.
     *
     * Read rarely, because it does not change during a trip. */
    { name: "battery_kwh", title: "Akkukapazität", unit: "kWh", put: 1,
      did: "222AB2", address: "AKKU11", rarely: 40,
      downhill: 0, len_total: 4, divider: 1310770, min: 10, max: 200 },

    /* The range that the car calculates itself. Interesting as a cross-check
     * against jolt's forecast - the same question, two answers.
     *
     * The first two data bytes - that is how codingABI reads it. WiCAN takes
     * one further on; which is right will be told by the first trip. The
     * bound catches the wrong case. */
    { name: "range_km", title: "Reichweite (Auto)", unit: "km",
      put: 0, did: "222AB6", address: "AKKU11", rarely: 10,
      downhill: 0, len_total: 2, min: 0, max: 999 },

    /* The battery temperature. It determines the charging power, and so far
     * `charging/curves.temperature_factor` takes the **outside** temperature
     * as a substitute - the comment there itself says that it underestimates
     * the cold of the battery after a night outdoors. Here is the right
     * value. */
    { name: "batterie_c", title: "Batterietemperatur", unit: "°C",
      put: 1, did: "222A0B", address: "BMS", rarely: 10,
      downhill: 0, len_total: 1, divider: 2, offset: -40 },

    /* The power of the A/C compressor - derived from two measurements, not
     * copied from a source.
     *
     * None of the three references (spot2000, WiCAN, codingABI) names a
     * conversion for `220800`; spot2000 lists it as "equation missing". The
     * response carries eleven bytes, and four of them lie in the plausible
     * watt range - guessing would have been especially tempting and
     * especially wrong.
     *
     * A difference measurement at the vehicle decided it, once with and once
     * without the compressor running:
     *
     *              b0    b1b2   b3b4   b5b6   b7
     *     off    0x10       0      0      0    0
     *     on     0x51    9408   9408   2618   14
     *     (third, partial load)  3648   3712   935    5
     *
     * From this:
     *   - `b0` bit 0 is on/off.
     *   - `b1b2` and `b3b4` run alike and much higher - target and actual
     *     speed. Read as watts, 9.4 kW would be too much for an A/C
     *     compressor.
     *   - `b5b6` is the **power in watts**: null when off, 935 at partial
     *     load, 2618 at full cooling. Exactly the profile.
     *   - `b7` is the same quantity, coarser - the ratio b5b6/b7 is exactly
     *     187 in both measurements.
     *
     * The speed fits: 3650 to 9408 revolutions is factor 2.58, 935 to
     * 2618 watts factor 2.80 - approximately proportional, so roughly equal
     * torque. The bound catches it in case that is different on another
     * vehicle after all. */
    { name: "compressor_w", title: "Klimakompressor", unit: "W",
      // Every fourth round (about a minute). Every twentieth left one sample
      // per four minutes, and that is no measurement of a compressor that
      // switches on and off.
      put: 0, did: "220800", address: "CLIMATE", rarely: 4,
      downhill: 5, len_total: 2, min: 0, max: 8000,
      also: [
        { name: "compressor_upm", title: "Kompressor-Drehzahl",
          unit: "/min", put: 0, downhill: 3, len_total: 2 },
        // Bit 0 of b0. `mask` cuts it out.
        { name: "compressor_at", title: "Kompressor an", unit: null,
          put: 0, downhill: 0, len_total: 1, mask: 1 },
      ] },

    /* ===================================================================
     * More for the consumption analysis (research of 13 Oct 2026)
     * ===================================================================
     *
     * Source: spot2000's MEB list ("VW MEB UDS PIDs list", version 164) -
     * all of these are in it, none has been verified on this car yet. That is
     * why every row is rare, none is required, and the plausibility bounds
     * are tight: a row that does not answer drops out for the session (the
     * same mechanism as for the climate values), one that answers
     * nonsense becomes null.
     *
     * Everything is stored with the point (`raw_values`), also the ones whose
     * conversion is open: the analysis can be done afterwards, a missing
     * measurement cannot be made up. */

    /* Temperature spread of the battery: hottest and coldest point, each
     * 16-bit /64, the point number follows. Cold cells charge slowly and
     * pull the consumption up; the spread says how well the pack is
     * conditioned. */
    { name: "batt_temp_max_c", title: "Batterie heissester Punkt", unit: "°C",
      put: 1, did: "221E0E", address: "BMS", rarely: 5,
      downhill: 0, len_total: 2, sign: true, divider: 64, min: -40, max: 90 },
    { name: "batt_temp_min_c", title: "Batterie kaeltester Punkt", unit: "°C",
      put: 1, did: "221E0F", address: "BMS", rarely: 5,
      downhill: 0, len_total: 2, sign: true, divider: 64, min: -40, max: 90 },

    /* The coolant circuit of the battery: outlet in bytes 0-1, inlet in
     * bytes 2-3, each /64. The difference is the heat that leaves the pack
     * (or goes into it) - an energy item that is otherwise invisible. */
    { name: "coolant_in_c", title: "Kuehlmittel Eingang", unit: "°C",
      put: 1, did: "22189D", address: "BMS", rarely: 5,
      downhill: 2, len_total: 2, sign: true, divider: 64, min: -40, max: 90,
      also: [
        { name: "coolant_out_c", title: "Kuehlmittel Ausgang", unit: "°C",
          put: 1, downhill: 0, len_total: 2, sign: true, divider: 64, min: -40, max: 90 },
      ] },
    { name: "circ_pump_pct", title: "Umwaelzpumpe Batterie", unit: "%",
      put: 0, did: "22743B", address: "BMS", rarely: 5,
      downhill: 0, len_total: 1, min: 0, max: 100 },

    /* What the battery may deliver at the moment (the other direction to
     * `charge_limit_a`): cold and low charge level cut the power, and with
     * it the recuperation. */
    { name: "discharge_limit_a", title: "Entladegrenze", unit: "A", put: 0,
      did: "221E1C", address: "BMS", rarely: 10,
      downhill: 0, len_total: 2, divider: 5 },

    /* Driving position P/R/N/D/B: 08 P, 07 R, 06 N, 05 D, 0C B (per the
     * list; the position byte is the second payload byte). B is the strong
     * recuperation - consumption of a drive in B and in D must not be
     * thrown into one pot. */
    { name: "gear_raw", title: "Fahrstufe", unit: null, put: 0,
      did: "22210E", address: "VEHICLE", rarely: 2,
      downhill: 1, len_total: 1 },

    /* Cell voltages, highest and lowest cell: the first two payload bytes,
     * /4096 V (evDash and ev-charge-tracker agree; spot2000 only says that the
     * last byte is the cell number). The spread between the two is the
     * balancing state of the pack, and a pack that is out of balance
     * delivers less than its label - it belongs next to the capacity. The
     * bounds (2.0 - 4.5 V) throw the value away if the scale is wrong. */
    { name: "cell_max_v", title: "Zelle hoechste Spannung", unit: "V",
      put: 3, did: "221E33", address: "BMS", rarely: 5,
      downhill: 0, len_total: 2, divider: 4096, min: 2, max: 4.5 },
    { name: "cell_min_v", title: "Zelle niedrigste Spannung", unit: "V",
      put: 3, did: "221E34", address: "BMS", rarely: 5,
      downhill: 0, len_total: 2, divider: 4096, min: 2, max: 4.5 },

    /* Motor torque per axle in Nm, signed 16-bit (danjulio/ev_info_display,
     * vehicle control unit like the auxiliary load, so no address switch).
     * Torque times speed is the mechanical power at the wheel: together with
     * the pack power it splits the consumption into drive and losses, and in B
     * mode it shows how much is given back. (The source flips the sign in
     * reverse.) */
    { name: "torque_rear_nm", title: "Drehmoment hinten", unit: "Nm", put: 0,
      did: "22033B", address: "VEHICLE",
      downhill: 0, len_total: 2, sign: true, min: -1500, max: 1500 },


    /* The charging state the BMS side reports (codingABI): 01 precondition
     * met, 02 none, 03 error, 05 end, 16 AC, 18 trickle. Stored raw; the
     * charging analysis can tell a charge that stops early from one that ends. */
    { name: "charging_state_raw", title: "Ladezustand", unit: null, put: 0,
      did: "2215D5", address: "AKKU11", rarely: 10,
      downhill: 0, len_total: 1 },

    /* ----- Probes from the OBDb list for the ID.4 (2026-10-13) -----------
     *
     * OBDb/Volkswagen-ID.4 documents the conversions; the ID.Buzz sheet
     * there is empty, so nothing below is confirmed on this car. All of it is
     * read slowly, with tight bounds: what does not answer drops out for the
     * session, what falls outside the bounds becomes null. The first drive
     * tells which of them work. */

    /* Energy content of the pack right now: payload bytes 2-3 times 25 Wh.
     * (The first attempt read four bytes / 1 310 770 and got a constant
     * 0.001 - the upper two bytes are zero, the value sits in the lower
     * two. 1310 * 0.025 = 32.8 kWh = 45 % of 72.8, the charge level of
     * that drive.) It has to fall with the charge level. */
    { name: "energy_content_kwh", title: "Energieinhalt Akku", unit: "kWh",
      put: 1, did: "222AB8", address: "AKKU11", rarely: 10,
      downhill: 2, len_total: 2, divider: 40, min: 0, max: 120 },

    /* The car's own average consumption in seven categories (16 bit each,
     * /10; the categories are not named in the source). */
    { name: "avg_csmp_cat0", title: "Verbrauch Auto Kat. 0", unit: null, put: 1,
      did: "222AB7", address: "AKKU11", rarely: 40,
      downhill: 0, len_total: 2, divider: 10, min: 0, max: 100,
      also: [
        { name: "avg_csmp_cat1", title: "Verbrauch Auto Kat. 1", unit: null, put: 1,
          downhill: 2, len_total: 2, divider: 10, min: 0, max: 100 },
        { name: "avg_csmp_cat2", title: "Verbrauch Auto Kat. 2", unit: null, put: 1,
          downhill: 4, len_total: 2, divider: 10, min: 0, max: 100 },
        { name: "avg_csmp_cat3", title: "Verbrauch Auto Kat. 3", unit: null, put: 1,
          downhill: 6, len_total: 2, divider: 10, min: 0, max: 100 },
        { name: "avg_csmp_cat4", title: "Verbrauch Auto Kat. 4", unit: null, put: 1,
          downhill: 8, len_total: 2, divider: 10, min: 0, max: 100 },
        { name: "avg_csmp_cat5", title: "Verbrauch Auto Kat. 5", unit: null, put: 1,
          downhill: 10, len_total: 2, divider: 10, min: 0, max: 100 },
        { name: "avg_csmp_cat6", title: "Verbrauch Auto Kat. 6", unit: null, put: 1,
          downhill: 12, len_total: 2, divider: 10, min: 0, max: 100 },
      ] },

    /* Charge level to 0.01 %, signed 16 bit /100 (vehicle control unit). */
    { name: "soc_fine_pct", title: "Ladestand fein", unit: "%", put: 2,
      did: "223DEF", address: "VEHICLE", rarely: 2,
      downhill: 0, len_total: 2, sign: true, divider: 100, min: 0, max: 100 },

    /* Battery current as the motor controller sees it (/10 A) and the total
     * current of the HV auxiliaries (/100 A). */
    { name: "motor_batt_current_a", title: "Batteriestrom Motorsteuerung", unit: "A",
      put: 1, did: "22035E", address: "VEHICLE", rarely: 2,
      downhill: 0, len_total: 2, sign: true, divider: 10, min: -1000, max: 1000 },
    { name: "hv_aux_current_a", title: "HV-Nebenverbraucher Strom", unit: "A",
      put: 2, did: "220360", address: "VEHICLE", rarely: 5,
      downhill: 0, len_total: 2, sign: true, divider: 100, min: -100, max: 300 },

    /* Climate circuit: compressor speed (byte x 100 /min), refrigerant
     * pressure (byte x 0.2 bar), refrigerant pressure/temperature from the
     * second sensor block (16 bit x 0.0088 bar; 16 bit x 0.1 - 40 degC) and
     * the evaporator outlet temperature (16 bit /10, signed). */
    { name: "compressor_rpm_b", title: "Kompressor Drehzahl (2226)", unit: "1/min",
      put: 0, did: "222603", address: "CLIMATE", rarely: 8,
      downhill: 0, len_total: 1, factor: 100, min: 0, max: 10000 },
    { name: "refrig_p_bar", title: "Kältemitteldruck", unit: "bar", put: 1,
      did: "222605", address: "CLIMATE", rarely: 8,
      downhill: 0, len_total: 1, factor: 0.2, min: 0, max: 60 },
    { name: "refrig_p2_bar", title: "Kältemitteldruck Fühler 1", unit: "bar", put: 2,
      did: "224EEF", address: "CLIMATE", rarely: 8,
      downhill: 0, len_total: 2, factor: 0.0088, min: 0, max: 60,
      also: [
        { name: "refrig_t_c", title: "Kältemitteltemperatur Fühler 1", unit: "°C", put: 1,
          downhill: 2, len_total: 2, divider: 10, offset: -40, min: -40, max: 150 },
      ] },
    { name: "evaporator_t_c", title: "Verdampfer Temperatur", unit: "°C", put: 1,
      did: "222612", address: "CLIMATE", rarely: 8,
      downhill: 0, len_total: 2, sign: true, divider: 10, min: -40, max: 100 },

    /* 12 V battery (battery management on the 11-bit side): voltage
     * (16 bit /1000 + 4), current (32 bit signed /1000), charge level,
     * temperature (byte - 40). */
    { name: "aux12_v", title: "12-V-Batterie Spannung", unit: "V", put: 2,
      did: "222AF7", address: "AKKU11", rarely: 20,
      downhill: 0, len_total: 2, divider: 1000, offset: 4, min: 8, max: 17,
      also: [
        { name: "aux12_a", title: "12-V-Batterie Strom", unit: "A", put: 2,
          downhill: 2, len_total: 4, sign: true, divider: 1000, min: -200, max: 200 },
        { name: "aux12_soc_pct", title: "12-V-Batterie Ladestand", unit: "%", put: 0,
          downhill: 7, len_total: 1, min: 0, max: 100 },
        { name: "aux12_t_c", title: "12-V-Batterie Temperatur", unit: "°C", put: 0,
          downhill: 8, len_total: 1, offset: -40, min: -40, max: 100 },
      ] },

    /* DC/DC converter: low-side voltage and current (battery management, 11
     * bit) and the voltage from the converter's own control unit (16 bit
     * /512). */
    { name: "dcdc_low_v", title: "DC/DC Spannung niederseitig", unit: "V", put: 1,
      did: "222A53", address: "AKKU11", rarely: 10,
      downhill: 0, len_total: 1, divider: 10, min: 0, max: 20,
      also: [
        { name: "dcdc2_current_a", title: "DC/DC Strom (2)", unit: "A", put: 1,
          downhill: 1, len_total: 2, offset: -511, min: -200, max: 300 },
      ] },
    { name: "dcdc_v", title: "DC/DC Spannung", unit: "V", put: 2,
      did: "22465D", address: "DCDC", rarely: 10,
      downhill: 0, len_total: 2, divider: 512, min: 8, max: 17 },

    /* ----- Test block: everything else from the OBDb list (2026-10-13) --
     *
     * Read on purpose in one test drive to see which of them arrive on the
     * ID.Buzz at all (unconfirmed, conversions from the ID.4 sheet). Slow
     * (every 6th to 14th round), tight bounds. After the drive the ones that
     * stay empty or constant are removed again - each costs time in the round.
     * Not included: the 108 single cell voltages, 32-bit temperatures without a
     * scale (224672, 224FAE, 220805) and the GPS values. */
    { name: "motor_rpm", title: "Motordrehzahl", unit: "1/min", put: 0,
      did: "223DF8", address: "VEHICLE", rarely: 6,
      downhill: 0, len_total: 2, sign: true, divider: 2, min: -20000, max: 20000 },
    { name: "accel_ms2", title: "Beschleunigung", unit: "m/s²", put: 2,
      did: "224539", address: "VEHICLE", rarely: 6,
      downhill: 0, len_total: 2, sign: true, divider: 1000, min: -30, max: 30 },
    { name: "torque_req_nm", title: "Drehmoment angefordert", unit: "Nm", put: 0,
      did: "2229D4", address: "VEHICLE", rarely: 6,
      downhill: 0, len_total: 2, sign: true, divider: 10, min: -1500, max: 1500 },
    { name: "radiator_fan_pct", title: "Kühlerlüfter", unit: "%", put: 0,
      did: "222055", address: "VEHICLE", rarely: 7,
      downhill: 0, len_total: 2, divider: 100, min: 0, max: 100 },
    { name: "coolant_pump_pct", title: "Kühlmittelpumpe", unit: "%", put: 0,
      did: "22276D", address: "VEHICLE", rarely: 7,
      downhill: 0, len_total: 2, divider: 100, min: 0, max: 100 },
    { name: "dcdc_coolant_t_c", title: "Kühlmittel DC/DC", unit: "°C", put: 1,
      did: "2243B8", address: "VEHICLE", rarely: 7,
      downhill: 0, len_total: 2, sign: true, divider: 10, min: -40, max: 150 },
    { name: "hv_v_traction", title: "Batteriespannung Fahrbetrieb", unit: "V", put: 1,
      did: "224675", address: "VEHICLE", rarely: 7,
      downhill: 0, len_total: 2, sign: true, divider: 10, min: 0, max: 1000 },
    { name: "outside_t_cabin_c", title: "Außentemperatur Kabinenfühler", unit: "°C", put: 1,
      did: "22260A", address: "CLIMATE", rarely: 8,
      downhill: 0, len_total: 1, divider: 2, offset: -50, min: -50, max: 80 },
    { name: "air_pollution", title: "Luftgüte", unit: null, put: 1,
      did: "2226ED", address: "CLIMATE", rarely: 8,
      downhill: 0, len_total: 1, sign: true, divider: 10, min: -30, max: 30 },
    { name: "recirc_flap_pct", title: "Umluftklappe", unit: "%", put: 1,
      did: "22261E", address: "CLIMATE", rarely: 9,
      downhill: 2, len_total: 1, factor: 0.5, min: 0, max: 100 },
    { name: "defl_fl_t_c", title: "Ausströmer vorne links", unit: "°C", put: 1,
      did: "22260C", address: "CLIMATE", rarely: 9,
      downhill: 0, len_total: 1, factor: 0.333, min: 0, max: 100 },
    { name: "defl_fr_t_c", title: "Ausströmer vorne rechts", unit: "°C", put: 1,
      did: "22260D", address: "CLIMATE", rarely: 9,
      downhill: 0, len_total: 1, factor: 0.333, min: 0, max: 100 },
    { name: "t_flap_fl_pct", title: "Temperaturklappe links", unit: "%", put: 1,
      did: "222622", address: "CLIMATE", rarely: 9,
      downhill: 2, len_total: 1, factor: 0.5, min: 0, max: 100 },
    { name: "t_flap_fr_pct", title: "Temperaturklappe rechts", unit: "%", put: 1,
      did: "222626", address: "CLIMATE", rarely: 9,
      downhill: 2, len_total: 1, factor: 0.5, min: 0, max: 100 },
    { name: "cell_soc_max_pct", title: "Zell-Ladestand höchster", unit: "%", put: 2,
      did: "221E2C", address: "BMS", rarely: 10,
      downhill: 0, len_total: 2, divider: 100, min: 0, max: 100 },
    { name: "cell_soc_min_pct", title: "Zell-Ladestand niedrigster", unit: "%", put: 2,
      did: "221E2D", address: "BMS", rarely: 10,
      downhill: 0, len_total: 2, divider: 100, min: 0, max: 100 },
    { name: "hv_after_contacts_v", title: "HV nach den Schützen", unit: "V", put: 1,
      did: "22189B", address: "BMS", rarely: 10,
      downhill: 0, len_total: 2, factor: 0.5, offset: -1000, min: 0, max: 1000 },
    { name: "hv_before_v", title: "HV vor dem Hauptschalter", unit: "V", put: 1,
      did: "221E36", address: "BMS", rarely: 11,
      downhill: 0, len_total: 2, factor: 0.03125, min: 0, max: 1000 },
    { name: "hv_after_v", title: "HV nach dem Hauptschalter", unit: "V", put: 1,
      did: "221E38", address: "BMS", rarely: 11,
      downhill: 0, len_total: 2, factor: 0.03125, min: 0, max: 1000 },
    { name: "hv_charge_v", title: "HV Ladespannung", unit: "V", put: 1,
      did: "221E39", address: "BMS", rarely: 11,
      downhill: 0, len_total: 2, sign: true, factor: 0.03125, min: -1000, max: 1000 },
    { name: "batt_ptc_v", title: "Batterieheizer Spannung", unit: "V", put: 1,
      did: "221621", address: "BMS", rarely: 12,
      downhill: 0, len_total: 1, divider: 10, min: 0, max: 500 },
    { name: "batt_ecu_t_c", title: "Batterie-Steuergerät Temperatur", unit: "°C", put: 0,
      did: "221622", address: "BMS", rarely: 12,
      downhill: 0, len_total: 1, offset: -50, min: -50, max: 150 },
    { name: "batt_ptc_t1_c", title: "Batterieheizer Temp. 1", unit: "°C", put: 0,
      did: "221623", address: "BMS", rarely: 12,
      downhill: 0, len_total: 1, offset: -50, min: -50, max: 150 },
    { name: "batt_ptc_t2_c", title: "Batterieheizer Temp. 2", unit: "°C", put: 0,
      did: "221624", address: "BMS", rarely: 12,
      downhill: 0, len_total: 1, offset: -50, min: -50, max: 150 },
    { name: "batt_mod_t_01", title: "Akkumodul 1 Temperatur", unit: "°C", put: 1,
      did: "221EAE", address: "BMS", rarely: 12,
      downhill: 0, len_total: 2, divider: 8, offset: -40, min: -40, max: 100 },
    { name: "batt_mod_t_02", title: "Akkumodul 2 Temperatur", unit: "°C", put: 1,
      did: "221EAF", address: "BMS", rarely: 12,
      downhill: 0, len_total: 2, divider: 8, offset: -40, min: -40, max: 100 },
    { name: "batt_mod_t_03", title: "Akkumodul 3 Temperatur", unit: "°C", put: 1,
      did: "221EB0", address: "BMS", rarely: 12,
      downhill: 0, len_total: 2, divider: 8, offset: -40, min: -40, max: 100 },
    { name: "batt_mod_t_04", title: "Akkumodul 4 Temperatur", unit: "°C", put: 1,
      did: "221EB1", address: "BMS", rarely: 12,
      downhill: 0, len_total: 2, divider: 8, offset: -40, min: -40, max: 100 },
    { name: "batt_mod_t_05", title: "Akkumodul 5 Temperatur", unit: "°C", put: 1,
      did: "221EB2", address: "BMS", rarely: 12,
      downhill: 0, len_total: 2, divider: 8, offset: -40, min: -40, max: 100 },
    { name: "batt_mod_t_06", title: "Akkumodul 6 Temperatur", unit: "°C", put: 1,
      did: "221EB3", address: "BMS", rarely: 12,
      downhill: 0, len_total: 2, divider: 8, offset: -40, min: -40, max: 100 },
    { name: "batt_mod_t_07", title: "Akkumodul 7 Temperatur", unit: "°C", put: 1,
      did: "221EB4", address: "BMS", rarely: 12,
      downhill: 0, len_total: 2, divider: 8, offset: -40, min: -40, max: 100 },
    { name: "batt_mod_t_08", title: "Akkumodul 8 Temperatur", unit: "°C", put: 1,
      did: "221EB5", address: "BMS", rarely: 12,
      downhill: 0, len_total: 2, divider: 8, offset: -40, min: -40, max: 100 },
    { name: "batt_mod_t_09", title: "Akkumodul 9 Temperatur", unit: "°C", put: 1,
      did: "221EB6", address: "BMS", rarely: 12,
      downhill: 0, len_total: 2, divider: 8, offset: -40, min: -40, max: 100 },
    { name: "batt_mod_t_10", title: "Akkumodul 10 Temperatur", unit: "°C", put: 1,
      did: "221EB7", address: "BMS", rarely: 12,
      downhill: 0, len_total: 2, divider: 8, offset: -40, min: -40, max: 100 },
    { name: "batt_mod_t_11", title: "Akkumodul 11 Temperatur", unit: "°C", put: 1,
      did: "221EB8", address: "BMS", rarely: 12,
      downhill: 0, len_total: 2, divider: 8, offset: -40, min: -40, max: 100 },
    { name: "batt_mod_t_12", title: "Akkumodul 12 Temperatur", unit: "°C", put: 1,
      did: "221EB9", address: "BMS", rarely: 12,
      downhill: 0, len_total: 2, divider: 8, offset: -40, min: -40, max: 100 },
    { name: "batt_mod_t_13", title: "Akkumodul 13 Temperatur", unit: "°C", put: 1,
      did: "221EBA", address: "BMS", rarely: 12,
      downhill: 0, len_total: 2, divider: 8, offset: -40, min: -40, max: 100 },
    { name: "batt_mod_t_14", title: "Akkumodul 14 Temperatur", unit: "°C", put: 1,
      did: "221EBB", address: "BMS", rarely: 12,
      downhill: 0, len_total: 2, divider: 8, offset: -40, min: -40, max: 100 },
    { name: "batt_mod_t_15", title: "Akkumodul 15 Temperatur", unit: "°C", put: 1,
      did: "221EBC", address: "BMS", rarely: 12,
      downhill: 0, len_total: 2, divider: 8, offset: -40, min: -40, max: 100 },
    { name: "batt_mod_t_16", title: "Akkumodul 16 Temperatur", unit: "°C", put: 1,
      did: "221EBD", address: "BMS", rarely: 12,
      downhill: 0, len_total: 2, divider: 8, offset: -40, min: -40, max: 100 },
    { name: "batt_mod_t_17", title: "Akkumodul 17 Temperatur", unit: "°C", put: 1,
      did: "227425", address: "BMS", rarely: 12,
      downhill: 0, len_total: 2, divider: 8, offset: -40, min: -40, max: 100 },
    { name: "batt_mod_t_18", title: "Akkumodul 18 Temperatur", unit: "°C", put: 1,
      did: "227426", address: "BMS", rarely: 12,
      downhill: 0, len_total: 2, divider: 8, offset: -40, min: -40, max: 100 },
    { name: "aux12_resistance_mohm", title: "12-V-Batterie Widerstand", unit: "mΩ", put: 1,
      did: "222A0E", address: "AKKU11", rarely: 14,
      downhill: 0, len_total: 1, factor: 0.2, min: 0, max: 100 },
    { name: "obc_hvdc_a", title: "Ladegerät HV-Strom", unit: "A", put: 1,
      did: "22103D", address: "CHARGER", rarely: 14,
      downhill: 0, len_total: 2, divider: 10, min: -50, max: 500 },
    { name: "obc_cycle_kwh", title: "Ladegerät Zyklusenergie", unit: "kWh", put: 2,
      did: "22103E", address: "CHARGER", rarely: 14,
      downhill: 0, len_total: 2, divider: 100, min: 0, max: 1000 },
    { name: "obc_efficiency_raw", title: "Ladegerät Wirkungsgrad (roh)", unit: null, put: 1,
      did: "2215D6", address: "CHARGER", rarely: 14,
      downhill: 0, len_total: 1, divider: 10, offset: 75, min: 0, max: 200 },
    { name: "obc_coolant_t_c", title: "Ladegerät Kühlmittel", unit: "°C", put: 0,
      did: "2215E2", address: "CHARGER", rarely: 14,
      downhill: 0, len_total: 1, offset: -40, min: -40, max: 150 },
    { name: "obc_duration_min", title: "Ladegerät Ladedauer gesamt", unit: "min", put: 0,
      did: "2215EE", address: "CHARGER", rarely: 40,
      downhill: 0, len_total: 4, min: 0, max: 100000000 },
    { name: "obc_socket_t_c", title: "Ladebuchse Temperatur", unit: "°C", put: 1,
      did: "221DDA", address: "CHARGER", rarely: 14,
      downhill: 1, len_total: 2, divider: 10, offset: -55, min: -55, max: 150 },

    /* Not read (drive of 2026-10-13: no answer or constant): CO2 (2242DB),
     * humidity (2227C4), seat heating (223ADF/223AE0), recirculation
     * (22263B). */

    /* Very last and only rarely: these two need a protocol switch (see
     * CLIMATE). If it goes wrong, the mandatory values of this round have
     * long been read.
     *
     * The outside temperature is the biggest single item of the cold and
     * used to go into the consumption model from a forecast. From the car it
     * is measured, from the route, at the right time. */
    /* The cabin heater (PTC air heater, HV current) - the missing piece of
     * the heating. `ptc_current_a` above is the battery heater and read 0 A on
     * every drive. The list names the parameter (0801 on the climate unit)
     * but has no conversion; the compressor sits next to it under 0800 with
     * eleven bytes. Until a drive with the heater on shows the right bytes,
     * the first bytes are stored unconverted, in the windows that matched
     * for the compressor: b0, b1-b2, b3-b4, b5-b6. The bounds are wide on
     * purpose - this is collecting, not displaying. */
    { name: "ptc_air_b0", title: "Zuheizer Byte 0", unit: null, put: 0,
      did: "220801", address: "CLIMATE", rarely: 4,
      downhill: 0, len_total: 1,
      also: [
        { name: "ptc_air_b1", title: "Zuheizer Byte 1-2", unit: null, put: 0,
          downhill: 1, len_total: 2 },
        { name: "ptc_air_b3", title: "Zuheizer Byte 3-4", unit: null, put: 0,
          downhill: 3, len_total: 2 },
        { name: "ptc_air_b5", title: "Zuheizer Byte 5-6", unit: null, put: 0,
          downhill: 5, len_total: 2 },
      ] },

    { name: "outside_temp_c", title: "Aussentemperatur", unit: "°C",
      put: 1, did: "222609", address: "CLIMATE", rarely: 20,
      downhill: 0, len_total: 1, divider: 2, offset: -50 },

    { name: "inside_temp_c", title: "Innentemperatur", unit: "°C",
      put: 1, did: "222613", address: "CLIMATE", rarely: 20,
      downhill: 0, len_total: 2, divider: 5, offset: -40 },
  ],
};
