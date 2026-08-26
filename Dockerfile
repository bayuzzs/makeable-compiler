FROM node:24-bookworm-slim

ARG TARGETARCH
ARG ARDUINO_CLI_VERSION=1.5.1
ARG ESP32_CORE_VERSION=3.3.8
ARG ADAFRUIT_NEOPIXEL_VERSION=1.15.5
ARG ADAFRUIT_BUSIO_VERSION=1.17.4
ARG ADAFRUIT_GFX_VERSION=1.12.6
ARG ADAFRUIT_SH110X_VERSION=2.1.15
ARG ADAFRUIT_SSD1306_VERSION=2.5.17
ARG MFRC522_VERSION=1.4.12

ENV NODE_ENV=production \
    ARDUINO_CLI_VERSION=${ARDUINO_CLI_VERSION} \
    ESP32_CORE_VERSION=${ESP32_CORE_VERSION} \
    ARDUINO_DIRECTORIES_DATA=/opt/arduino/data \
    ARDUINO_DIRECTORIES_DOWNLOADS=/opt/arduino/downloads \
    ARDUINO_DIRECTORIES_USER=/opt/arduino/user

RUN apt-get update \
    && apt-get install --yes --no-install-recommends ca-certificates curl \
    && case "${TARGETARCH}" in \
         amd64) asset="Linux_64bit"; checksum="28a8e119c498a25607821c36cb2dc49e8463941b261a0d99091baa7bc692dd2b" ;; \
         arm64) asset="Linux_ARM64"; checksum="1e69e077479f300614d4551334e0a33f08ee40b04315d83b8e7e0e94f0d0ee62" ;; \
         *) echo "Unsupported architecture: ${TARGETARCH}" >&2; exit 1 ;; \
       esac \
    && curl --fail --location --retry 3 --output /tmp/arduino-cli.tar.gz \
         "https://github.com/arduino/arduino-cli/releases/download/v${ARDUINO_CLI_VERSION}/arduino-cli_${ARDUINO_CLI_VERSION}_${asset}.tar.gz" \
    && echo "${checksum}  /tmp/arduino-cli.tar.gz" | sha256sum --check --strict \
    && tar --extract --gzip --file /tmp/arduino-cli.tar.gz --directory /usr/local/bin arduino-cli \
    && rm /tmp/arduino-cli.tar.gz \
    && mkdir --parents "$ARDUINO_DIRECTORIES_DATA" "$ARDUINO_DIRECTORIES_DOWNLOADS" "$ARDUINO_DIRECTORIES_USER" \
    && arduino-cli core update-index \
         --additional-urls https://espressif.github.io/arduino-esp32/package_esp32_index.json \
    && arduino-cli core install "esp32:esp32@${ESP32_CORE_VERSION}" \
         --additional-urls https://espressif.github.io/arduino-esp32/package_esp32_index.json \
    && arduino-cli lib update-index \
    && arduino-cli lib install \
         "Adafruit NeoPixel@${ADAFRUIT_NEOPIXEL_VERSION}" \
         "Adafruit BusIO@${ADAFRUIT_BUSIO_VERSION}" \
         "Adafruit GFX Library@${ADAFRUIT_GFX_VERSION}" \
         "Adafruit SH110X@${ADAFRUIT_SH110X_VERSION}" \
         "Adafruit SSD1306@${ADAFRUIT_SSD1306_VERSION}" \
         "MFRC522@${MFRC522_VERSION}" \
    && arduino-cli core list \
    && apt-get purge --yes --auto-remove curl \
    && rm --recursive --force /var/lib/apt/lists/* "$ARDUINO_DIRECTORIES_DOWNLOADS"/*

RUN apt-get update \
    && apt-get install --yes --no-install-recommends python3 \
    && rm --recursive --force /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src

RUN useradd --create-home --uid 10001 compiler \
    && chown --recursive compiler:compiler /opt/arduino /app

USER compiler

EXPOSE 8080

CMD ["node", "src/index.js"]
