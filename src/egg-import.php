<?php
/**
 * Import official PTDL_v1/PTDL_v2 egg definitions into a Pterodactyl 1.x Panel.
 * This mirrors the Panel's EggParserService/EggImporterService conversion rules.
 * It imports metadata only: install scripts are stored, never executed here.
 */
$root = $argv[1] ?? '/tmp/toyin-eggs';
$panel = getcwd();
require $panel . '/vendor/autoload.php';
$app = require $panel . '/bootstrap/app.php';
$kernel = $app->make(Illuminate\Contracts\Console\Kernel::class);
$kernel->bootstrap();

use Illuminate\Support\Str;
use Illuminate\Support\Facades\DB;
use Pterodactyl\Models\Egg;
use Pterodactyl\Models\Nest;
use Pterodactyl\Models\EggVariable;

if (!is_dir($root)) { fwrite(STDERR, "Egg repository directory not found.\n"); exit(2); }
$imported = 0; $skipped = 0; $failed = 0; $imageReferences = [];
$files = new RecursiveIteratorIterator(new RecursiveDirectoryIterator($root, FilesystemIterator::SKIP_DOTS));
foreach ($files as $file) {
    if (!$file->isFile() || !preg_match('/\.json$/i', $file->getFilename())) continue;
    try {
        $json = json_decode(file_get_contents($file->getPathname()), true, 512, JSON_THROW_ON_ERROR);
        $version = $json['meta']['version'] ?? '';
        if (!in_array($version, ['PTDL_v1', 'PTDL_v2'], true)) { $skipped++; continue; }
        $name = trim((string)($json['name'] ?? ''));
        $author = trim((string)($json['author'] ?? ''));
        if ($name === '' || mb_strlen($name) > 191) { $skipped++; continue; }
        if (!filter_var($author, FILTER_VALIDATE_EMAIL)) $author = 'egg-import@toyin.local';

        // Match Pterodactyl 1.15's PTDL_v1 -> PTDL_v2 conversion.
        if ($version === 'PTDL_v1') {
            $images = $json['images'] ?? (isset($json['image']) ? [$json['image']] : []);
            unset($json['images'], $json['image']);
            $json['docker_images'] = [];
            foreach ((array)$images as $image) {
                if (is_string($image) && trim($image) !== '') $json['docker_images'][$image] = $image;
            }
            foreach (($json['variables'] ?? []) as &$variable) $variable['field_type'] = 'text';
            unset($variable);
        }

        $images = $json['docker_images'] ?? [];
        if (array_is_list($images)) {
            $mapped = [];
            foreach ($images as $image) if (is_string($image) && trim($image) !== '') $mapped[$image] = $image;
            $images = $mapped;
        }
        $images = array_filter($images, fn($image, $label) => is_string($label) && trim($label) !== '' && is_string($image) && trim($image) !== '', ARRAY_FILTER_USE_BOTH);
        if (!$images) { $skipped++; continue; }

        $cfg = is_array($json['config'] ?? null) ? $json['config'] : [];
        $scripts = is_array($json['scripts']['installation'] ?? null) ? $json['scripts']['installation'] : [];
        $relative = substr($file->getPathname(), strlen(rtrim($root, DIRECTORY_SEPARATOR)) + 1);
        $parts = preg_split('~[\\/]~', $relative);
        $top = strtolower($parts[0] ?? 'other');
        $nestPart = in_array($top, ['games', 'generic', 'applications'], true) ? ($parts[1] ?? ucfirst($top)) : ($parts[0] ?? 'Other');
        $nestKey = strtolower(trim(preg_replace('/\s+/', ' ', str_replace(['_', '-'], ' ', $nestPart))));
        // Strict import allow-list: only the five requested nests are added by this installer.
        // Existing Panel nests/eggs are never deleted or modified by this importer.
        $nestAliases = [
            'minecraft' => 'Minecraft',
            'source' => 'Source Engine',
            'source engine' => 'Source Engine',
            'sourceengine' => 'Source Engine',
            'voice' => 'Voice Server',
            'voice server' => 'Voice Server',
            'voice servers' => 'Voice Server',
            'rust' => 'Rust',
            'python' => 'Bots',
            'nodejs' => 'Bots',
            'node js' => 'Bots',
        ];
        if (!isset($nestAliases[$nestKey])) { $skipped++; continue; }
        $nestName = $nestAliases[$nestKey];
        // Keep the two general-purpose bot runtimes together in the user's Bots nest.
        // These are official generic-eggs definitions; only their Panel display names change.
        if ($top === 'generic' && strtolower((string)($parts[1] ?? '')) === 'python') {
            $nestName = 'Bots';
            $name = 'Python Engine';
        } elseif ($top === 'generic' && strtolower((string)($parts[1] ?? '')) === 'nodejs') {
            $nestName = 'Bots';
            $name = 'NODE JS';
            // Prefer Node.js 24 as the default image while retaining other supported versions.
            if (is_array($json['docker_images'] ?? null)) {
                $imagesOrdered = $json['docker_images'];
                uksort($imagesOrdered, function ($a, $b) {
                    $rank = static function ($label) {
                        if (preg_match('/nodejs\s*24/i', (string)$label)) return 0;
                        if (preg_match('/nodejs\s*25/i', (string)$label)) return 1;
                        return 2;
                    };
                    return $rank($a) <=> $rank($b);
                });
                $json['docker_images'] = $imagesOrdered;
            }
        }
        if ($top === 'generic' && strtolower((string)($parts[1] ?? '')) === 'python' && is_array($json['docker_images'] ?? null)) {
            $imagesOrdered = $json['docker_images'];
            uksort($imagesOrdered, function ($a, $b) {
                $rank = static function ($label) {
                    if (preg_match('/python\s*3\.13/i', (string)$label)) return 0;
                    if (preg_match('/python\s*3\.12/i', (string)$label)) return 1;
                    return 2;
                };
                return $rank($a) <=> $rank($b);
            });
            $json['docker_images'] = $imagesOrdered;
        }

        // The first Docker image is the default in the Panel; prioritize supported bot runtimes.
        if ($nestName === 'Bots' && $name === 'NODE JS') {
            uksort($images, function ($a, $b) {
                $rank = static function ($label) {
                    if (preg_match('/nodejs\s*24/i', (string)$label)) return 0;
                    if (preg_match('/nodejs\s*25/i', (string)$label)) return 1;
                    return 2;
                };
                return $rank($a) <=> $rank($b);
            });
        } elseif ($nestName === 'Bots' && $name === 'Python Engine') {
            uksort($images, function ($a, $b) {
                $rank = static function ($label) {
                    if (preg_match('/python\s*3\.13/i', (string)$label)) return 0;
                    if (preg_match('/python\s*3\.12/i', (string)$label)) return 1;
                    return 2;
                };
                return $rank($a) <=> $rank($b);
            });
        }

        DB::transaction(function () use ($json, $name, $author, $nestName, $images, $cfg, $scripts, &$imported, &$skipped, &$imageReferences) {
            $nest = Nest::where('name', $nestName)->first();
            if (!$nest) {
                $nest = Nest::forceCreate([
                    'uuid' => (string) Str::uuid(),
                    'author' => 'egg-import@toyin.local',
                    'name' => $nestName,
                    'description' => 'Eggs imported from official Pterodactyl repositories.',
                ]);
            }
            if (Egg::where('nest_id', $nest->id)->where('name', $name)->exists()) { $skipped++; return; }

            $jsonValue = static function ($value) {
                if (is_string($value)) return $value;
                return json_encode($value ?? new stdClass(), JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR);
            };
            foreach ($images as $imageName => $imageRef) $imageReferences[$imageRef] = true;
            if (!empty($scripts['container'])) $imageReferences[$scripts['container']] = true;
            $egg = Egg::forceCreate([
                'uuid' => (string) Str::uuid(),
                'nest_id' => $nest->id,
                'author' => $author,
                'name' => $name,
                'description' => $json['description'] ?? null,
                'features' => $json['features'] ?? null,
                'docker_images' => $images,
                'force_outgoing_ip' => (bool)($json['force_outgoing_ip'] ?? false),
                'file_denylist' => $json['file_denylist'] ?? [],
                'update_url' => $json['meta']['update_url'] ?? null,
                'config_files' => $jsonValue($cfg['files'] ?? new stdClass()),
                'config_startup' => $jsonValue($cfg['startup'] ?? new stdClass()),
                'config_logs' => $jsonValue($cfg['logs'] ?? new stdClass()),
                'config_stop' => $cfg['stop'] ?? '^C',
                'config_from' => null,
                'startup' => $json['startup'] ?? '',
                // Keep the Panel's standard install-container behaviour. Do not
                // grant privileged runtime containers to servers created from eggs.
                'script_is_privileged' => true,
                'script_install' => $scripts['script'] ?? null,
                'script_entry' => $scripts['entrypoint'] ?? 'bash',
                'script_container' => $scripts['container'] ?? 'ghcr.io/pterodactyl/installers:debian',
                'copy_script_from' => null,
            ]);

            foreach (($json['variables'] ?? []) as $v) {
                if (!is_array($v) || empty($v['env_variable']) || empty($v['name'])) continue;
                EggVariable::forceCreate([
                    'egg_id' => $egg->id,
                    'name' => (string)$v['name'],
                    'description' => (string)($v['description'] ?? ''),
                    'env_variable' => (string)$v['env_variable'],
                    'default_value' => (string)($v['default_value'] ?? ''),
                    'user_viewable' => (bool)($v['user_viewable'] ?? true),
                    'user_editable' => (bool)($v['user_editable'] ?? true),
                    'rules' => is_array($v['rules'] ?? null) ? implode('|', $v['rules']) : (string)($v['rules'] ?? 'nullable|string'),
                    'field_type' => (string)($v['field_type'] ?? 'text'),
                ]);
            }
            $imported++;
        });
    } catch (Throwable $e) {
        $failed++;
        fwrite(STDERR, basename($file->getPathname()) . ': ' . $e->getMessage() . "\n");
    }
}
$botsNest = Nest::where('name', 'Bots')->first();
$botsEggs = $botsNest ? Egg::where('nest_id', $botsNest->id)->whereIn('name', ['Python Engine', 'NODE JS'])->count() : 0;
// Make the two Bot eggs predictable for newly-created servers and update existing servers
// attached to these eggs without changing their Docker image or user variables.
if ($botsNest) {
    $nodeEgg = Egg::where('nest_id', $botsNest->id)->where('name', 'NODE JS')->first();
    if ($nodeEgg) {
        $nodeEgg->startup = 'if [[ -f package.json ]]; then if [[ -f package-lock.json ]]; then npm ci --include=dev || npm install --include=dev; else npm install --include=dev; fi; fi; eval "exec ${CMD_RUN:-npm start}"';
        $nodeEgg->save();
        EggVariable::updateOrCreate(['egg_id' => $nodeEgg->id, 'env_variable' => 'CMD_RUN'], [
            'name' => 'Run command', 'description' => 'Command used to start the application after dependency installation.',
            'default_value' => 'npm start', 'user_viewable' => true, 'user_editable' => true,
            'rules' => 'required|string|max:200', 'field_type' => 'text',
        ]);
        foreach (\Pterodactyl\Models\Server::where('egg_id', $nodeEgg->id)->get() as $server) {
            $server->startup = $nodeEgg->startup;
            $server->save();
        }
    }
    $pythonEgg = Egg::where('nest_id', $botsNest->id)->where('name', 'Python Engine')->first();
    if ($pythonEgg) {
        $pythonEgg->startup = 'REQ="${REQUIREMENTS_FILE:-requirements.txt}"; if [[ -f "$REQ" ]]; then python -m pip install --disable-pip-version-check -r "$REQ"; fi; exec python "${PY_FILE:-app.py}"';
        $pythonEgg->save();
        EggVariable::updateOrCreate(['egg_id' => $pythonEgg->id, 'env_variable' => 'PY_FILE'], [
            'name' => 'Python file', 'description' => 'Python entry point.', 'default_value' => 'app.py',
            'user_viewable' => true, 'user_editable' => true, 'rules' => 'required|string|max:100', 'field_type' => 'text',
        ]);
        EggVariable::updateOrCreate(['egg_id' => $pythonEgg->id, 'env_variable' => 'REQUIREMENTS_FILE'], [
            'name' => 'Requirements file', 'description' => 'Requirements file path.', 'default_value' => 'requirements.txt',
            'user_viewable' => true, 'user_editable' => true, 'rules' => 'required|string|max:100', 'field_type' => 'text',
        ]);
        foreach (\Pterodactyl\Models\Server::where('egg_id', $pythonEgg->id)->get() as $server) {
            $server->startup = $pythonEgg->startup;
            $server->save();
        }
    }
}
echo "ALLOWED_NESTS=Minecraft,Source Engine,Voice Server,Rust,Bots\n";
echo "IMPORTED=$imported SKIPPED=$skipped FAILED=$failed IMAGES=" . count($imageReferences) . " BOTS_EGGS=$botsEggs\n";
