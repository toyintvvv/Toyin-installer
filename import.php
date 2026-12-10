<?php
/**
 * Toyin egg bundle import helper.
 * Pterodactyl egg JSON files are imported in Admin > Nests > Import Egg.
 * This script prints the bundled egg filenames and validates their JSON syntax.
 */
$files = [__DIR__ . '/python.json', __DIR__ . '/nodejs.json'];
header('Content-Type: text/plain; charset=utf-8');
foreach ($files as $file) {
    if (!is_file($file)) { http_response_code(500); echo basename($file) . ": missing\\n"; continue; }
    json_decode(file_get_contents($file), true);
    if (json_last_error() !== JSON_ERROR_NONE) {
        http_response_code(500); echo basename($file) . ": invalid JSON\\n";
    } else {
        echo basename($file) . ": valid — import via Pterodactyl Admin > Nests > Import Egg\\n";
    }
}
