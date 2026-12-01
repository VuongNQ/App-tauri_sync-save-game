import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from scripts.release_metadata import check_database, check_versions


class ReleaseMetadataTests(unittest.TestCase):
    def test_checkout_versions_agree(self):
        check_versions(Path(__file__).resolve().parent.parent)

    def test_migration_configs_keep_source_freeze_separate(self):
        root = Path(__file__).resolve().parent.parent
        target = json.loads((root / "firebase.json").read_text())["firestore"]
        source = json.loads((root / "firebase.migration-source.json").read_text())["firestore"]
        self.assertEqual([t["database"] for t in target], ["(default)"])
        self.assertEqual([t["database"] for t in source], ["savegame"])
        self.assertNotEqual(source[0]["rules"], target[0]["rules"])
        check_database(root, "(default)")

    def test_database_must_have_deployable_rules(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            rules = root / "firestore.rules"
            rules.touch()
            (root / "firebase.json").write_text(json.dumps({
                "firestore": [{"database": "savegame", "rules": rules.name}]
            }))
            check_database(root, "savegame")
            for target in (None, "", "(default)", "other", " savegame "):
                with self.subTest(target=target), self.assertRaises(ValueError):
                    check_database(root, target)
            rules.unlink()
            with self.assertRaises(ValueError):
                check_database(root, "savegame")


if __name__ == "__main__":
    unittest.main()
