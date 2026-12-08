import argparse
import json
import re
import sys
import unicodedata
from collections import Counter
from pathlib import Path

import ifcopenshell
from ifcopenshell.util.element import get_psets


MAX_RECORDS_IN_REPORT = 100
MAX_REPORT_CHARS = 24000
MAX_PROPERTIES_PER_ELEMENT = 60
MAX_SEARCH_TEXT_PER_ELEMENT = 12000

NON_EQUIPMENT_CLASSES = {
    "IFCANNOTATION",
    "IFCGROUP",
}

STOP_WORDS = {
    "a", "as", "o", "os", "um", "uma", "uns", "umas",
    "de", "do", "da", "dos", "das", "em", "no", "na",
    "nos", "nas", "por", "para", "com", "e", "ou",
    "que", "qual", "quais", "como", "quanto", "quantos",
    "quantas", "existe", "existem", "tem", "tenho",
    "mostrar", "mostre", "listar", "liste", "contar",
    "conte", "total", "sobre", "arquivo", "modelo",
    "ifc", "the", "a", "an", "of", "in", "on", "with",
    "how", "many", "what", "which", "show", "list",
    "count", "there", "are", "is", "does", "do",
}


def normalize(value):
    text = str(value or "").lower()
    text = unicodedata.normalize("NFKD", text)
    text = "".join(
        character
        for character in text
        if not unicodedata.combining(character)
    )
    text = re.sub(r"[^a-z0-9]+", " ", text)
    return re.sub(r"\s+", " ", text).strip()


def value_to_text(value):
    if value is None:
        return ""

    if isinstance(value, dict):
        return "; ".join(
            f"{key}={value_to_text(item)}"
            for key, item in value.items()
        )

    if isinstance(value, (list, tuple, set)):
        return ", ".join(
            part
            for part in (value_to_text(item) for item in value)
            if part
        )

    wrapped = getattr(value, "wrappedValue", None)
    if wrapped is not None:
        return value_to_text(wrapped)

    return str(value).strip()


def safe_attribute(entity, name):
    try:
        return value_to_text(getattr(entity, name, None))
    except Exception:
        return ""


def get_assigned_type_info(element):
    relationships = []

    try:
        relationships.extend(getattr(element, "IsTypedBy", None) or [])
    except Exception:
        pass

    try:
        relationships.extend(getattr(element, "IsDefinedBy", None) or [])
    except Exception:
        pass

    for relationship in relationships:
        try:
            relating_type = getattr(relationship, "RelatingType", None)
            if relating_type is None:
                continue

            fields = [
                safe_attribute(relating_type, "Name"),
                safe_attribute(relating_type, "ElementType"),
                safe_attribute(relating_type, "ObjectType"),
                safe_attribute(relating_type, "PredefinedType"),
                safe_attribute(relating_type, "Manufacturer"),
                safe_attribute(relating_type, "ModelReference"),
            ]

            fields = list(dict.fromkeys(field for field in fields if field))

            if fields:
                return " | ".join(fields)

            return relating_type.is_a()
        except Exception:
            continue

    return ""


def get_container_name(element):
    try:
        relationships = getattr(element, "ContainedInStructure", None) or []
    except Exception:
        relationships = []

    for relationship in relationships:
        try:
            structure = getattr(relationship, "RelatingStructure", None)
            if structure is not None:
                return (
                    safe_attribute(structure, "Name")
                    or safe_attribute(structure, "LongName")
                    or structure.is_a()
                )
        except Exception:
            continue

    return ""


def get_classification_text(element):
    results = []

    try:
        associations = getattr(element, "HasAssociations", None) or []
    except Exception:
        associations = []

    for association in associations:
        try:
            if not association.is_a("IfcRelAssociatesClassification"):
                continue

            classification = getattr(
                association,
                "RelatingClassification",
                None
            )

            if classification is None:
                continue

            values = [
                safe_attribute(classification, "Identification"),
                safe_attribute(classification, "Name"),
                safe_attribute(classification, "Location"),
            ]

            values = list(dict.fromkeys(value for value in values if value))

            if values:
                results.append(" | ".join(values))
        except Exception:
            continue

    return " ; ".join(results)


def get_property_strings(element):
    try:
        try:
            property_sets = get_psets(element, should_inherit=True)
        except TypeError:
            property_sets = get_psets(element)
    except Exception:
        return []

    result = []

    for set_name, values in (property_sets or {}).items():
        if not isinstance(values, dict):
            continue

        for property_name, property_value in values.items():
            if str(property_name).lower() == "id":
                continue

            text_value = value_to_text(property_value)
            if text_value:
                result.append(f"{set_name}.{property_name}={text_value}")

    return result


def build_index(ifc_path, output_path):
    model = ifcopenshell.open(str(ifc_path))

    elements = []
    class_counts = Counter()
    type_counts = Counter()

    try:
        source_elements = model.by_type("IfcElement")
    except Exception:
        source_elements = []

    for element in source_elements:
        try:
            ifc_class = element.is_a()
        except Exception:
            ifc_class = "IfcElement"

        normalized_class = ifc_class.upper()

        # Exclui anotações e defensivamente descarta tipos.
        if normalized_class in NON_EQUIPMENT_CLASSES:
            continue
        if normalized_class.endswith("TYPE"):
            continue

        global_id = safe_attribute(element, "GlobalId")

        if not global_id:
            try:
                global_id = f"STEP:{element.id()}"
            except Exception:
                global_id = f"UNKNOWN:{len(elements) + 1}"

        name = safe_attribute(element, "Name")
        description = safe_attribute(element, "Description")
        object_type = safe_attribute(element, "ObjectType")
        element_type = safe_attribute(element, "ElementType")
        tag = safe_attribute(element, "Tag")
        predefined_type = safe_attribute(element, "PredefinedType")
        manufacturer = safe_attribute(element, "Manufacturer")
        model_reference = safe_attribute(element, "ModelReference")
        serial_number = safe_attribute(element, "SerialNumber")
        assigned_type = get_assigned_type_info(element)
        container = get_container_name(element)
        classification = get_classification_text(element)
        properties = get_property_strings(element)

        searchable_fields = [
            ifc_class,
            name,
            description,
            object_type,
            element_type,
            tag,
            predefined_type,
            manufacturer,
            model_reference,
            serial_number,
            assigned_type,
            container,
            classification,
            *properties,
        ]

        searchable_text = normalize(" ".join(searchable_fields))
        searchable_text = searchable_text[:MAX_SEARCH_TEXT_PER_ELEMENT]

        record = {
            "global_id": global_id,
            "ifc_class": ifc_class,
            "name": name,
            "description": description,
            "object_type": object_type,
            "element_type": element_type,
            "tag": tag,
            "predefined_type": predefined_type,
            "manufacturer": manufacturer,
            "model_reference": model_reference,
            "serial_number": serial_number,
            "assigned_type": assigned_type,
            "container": container,
            "classification": classification,
            "properties": properties[:MAX_PROPERTIES_PER_ELEMENT],
            "search_text": searchable_text,
        }

        elements.append(record)
        class_counts[ifc_class] += 1
        type_counts[assigned_type or ifc_class] += 1

    project_names = []

    try:
        for project in model.by_type("IfcProject"):
            project_name = safe_attribute(project, "Name")
            if project_name:
                project_names.append(project_name)
    except Exception:
        pass

    data = {
        "source_name": Path(ifc_path).name,
        "schema": getattr(model, "schema", "desconhecido"),
        "project_names": project_names,
        "element_count": len(elements),
        "class_counts": dict(class_counts.most_common()),
        "type_counts": dict(type_counts.most_common(100)),
        "elements": elements,
    }

    output_path = Path(output_path)
    output_path.parent.mkdir(parents=True, exist_ok=True)

    with output_path.open("w", encoding="utf-8") as output_file:
        json.dump(data, output_file, ensure_ascii=False)

    print(json.dumps({
        "source_name": data["source_name"],
        "schema": data["schema"],
        "element_count": data["element_count"],
        "output": str(output_path),
    }, ensure_ascii=False))


def load_categories(categories_path):
    path = Path(categories_path)

    with path.open("r", encoding="utf-8") as categories_file:
        data = json.load(categories_file)

    categories = data.get("categories", [])

    if not isinstance(categories, list):
        raise ValueError(
            "O arquivo de categorias precisa ter uma lista chamada categories."
        )

    return categories


def category_aliases(category):
    values = [
        category.get("id", ""),
        category.get("label_pt", ""),
        category.get("label_en", ""),
        *(category.get("aliases") or []),
    ]

    aliases = []
    seen = set()

    for value in values:
        normalized = normalize(value)
        if normalized and normalized not in seen:
            aliases.append(normalized)
            seen.add(normalized)

    return aliases


def category_exclusions(category):
    values = category.get("exclude_terms") or []
    return [normalize(value) for value in values if normalize(value)]


def find_categories_in_question(question, categories):
    normalized_question = normalize(question)
    padded_question = f" {normalized_question} "
    selected = []

    for category in categories:
        aliases = category_aliases(category)

        if any(f" {alias} " in padded_question for alias in aliases):
            selected.append(category)

    return selected


def record_matches_category(record, category):
    searchable = record.get("search_text", "")
    padded_searchable = f" {searchable} "

    if any(
        f" {exclude} " in padded_searchable
        for exclude in category_exclusions(category)
    ):
        return False

    return any(
        f" {alias} " in padded_searchable
        for alias in category_aliases(category)
    )


def determine_fallback_terms(question):
    normalized_question = normalize(question)
    return sorted({
        token
        for token in normalized_question.split()
        if len(token) >= 3 and token not in STOP_WORDS
    })


def format_record(record):
    fields = [
        f"GlobalId={record.get('global_id', '')}",
        f"IFC class={record.get('ifc_class', '')}",
    ]

    display_fields = [
        ("Name", "name"),
        ("ElementType", "element_type"),
        ("Type", "assigned_type"),
        ("ObjectType", "object_type"),
        ("PredefinedType", "predefined_type"),
        ("Manufacturer", "manufacturer"),
        ("ModelReference", "model_reference"),
        ("SerialNumber", "serial_number"),
        ("Tag", "tag"),
        ("Storey/container", "container"),
        ("Classification", "classification"),
    ]

    for label, key in display_fields:
        value = record.get(key, "")
        if value:
            fields.append(f"{label}={value}")

    properties = record.get("properties") or []
    if properties:
        fields.append("Properties=" + "; ".join(properties[:12]))

    return " | ".join(fields)


def query_index(index_path, categories_path, question):
    with Path(index_path).open("r", encoding="utf-8") as index_file:
        data = json.load(index_file)

    categories = load_categories(categories_path)
    selected_categories = find_categories_in_question(question, categories)

    lines = [
        f"IFC source: {data.get('source_name', 'unknown')}",
        f"IFC schema: {data.get('schema', 'unknown')}",
        f"Indexed equipment/element instances: {data.get('element_count', 0)}",
    ]

    project_names = data.get("project_names") or []
    if project_names:
        lines.append("Project(s): " + ", ".join(project_names))

    class_counts = data.get("class_counts") or {}
    if class_counts:
        lines.append(
            "Most frequent IFC classes: "
            + "; ".join(
                f"{name}={count}"
                for name, count in list(class_counts.items())[:15]
            )
        )

    all_records = data.get("elements", [])
    matches_by_category = {}

    if selected_categories:
        for category in selected_categories:
            matches = []
            seen_ids = set()

            for record in all_records:
                if not record_matches_category(record, category):
                    continue

                global_id = record.get("global_id") or ""
                if global_id in seen_ids:
                    continue

                seen_ids.add(global_id)
                matches.append(record)

            matches_by_category[category.get("id", "category")] = {
                "label": (
                    category.get("label_pt")
                    or category.get("label_en")
                    or category.get("id")
                ),
                "matches": matches,
            }

        selected_records = []
        selected_ids = set()

        for category_data in matches_by_category.values():
            for record in category_data["matches"]:
                global_id = record.get("global_id") or ""
                if global_id in selected_ids:
                    continue
                selected_ids.add(global_id)
                selected_records.append(record)

        lines.append(
            "Recognized categories: "
            + ", ".join(
                entry["label"]
                for entry in matches_by_category.values()
            )
        )

        for category_data in matches_by_category.values():
            lines.append(
                f"Candidates for {category_data['label']}: "
                f"{len(category_data['matches'])} unique instances."
            )
    else:
        terms = determine_fallback_terms(question)

        if not terms:
            type_counts = data.get("type_counts") or {}
            if type_counts:
                lines.append(
                    "Most frequent element types: "
                    + "; ".join(
                        f"{name}={count}"
                        for name, count in list(type_counts.items())[:20]
                    )
                )

            lines.append(
                "No specific category was recognized in the question. "
                "Ask for an equipment category, a model code, a property, "
                "or a storey."
            )
            print("\n".join(lines))
            return

        selected_records = []
        seen_ids = set()

        for record in all_records:
            searchable = record.get("search_text", "")
            padded_searchable = f" {searchable} "

            if any(f" {term} " in padded_searchable for term in terms):
                global_id = record.get("global_id") or ""
                if global_id in seen_ids:
                    continue

                seen_ids.add(global_id)
                selected_records.append(record)

        lines.append("Fallback search terms: " + ", ".join(terms))

    if not selected_records:
        lines.append(
            "No matching element was found. This does not prove that the "
            "equipment is absent: the IFC may use another supplier code, "
            "classification, language, or custom property."
        )
        print("\n".join(lines))
        return

    matched_class_counts = Counter(
        record.get("ifc_class", "unknown")
        for record in selected_records
    )

    lines.append(
        f"Total matching candidate instances: {len(selected_records)} "
        "(unique GlobalIds; type definitions are not counted)."
    )
    lines.append(
        "IFC classes of candidates: "
        + "; ".join(
            f"{name}={count}"
            for name, count in matched_class_counts.most_common()
        )
    )
    lines.append(
        "These are preselected text matches, not a guarantee that every "
        "candidate belongs to the requested category or that every instance "
        "was named consistently. Check Name, Type, Manufacturer, "
        "ModelReference, properties, and GlobalId."
    )
    lines.append("Candidate records:")

    added = 0

    for record in selected_records[:MAX_RECORDS_IN_REPORT]:
        formatted = "- " + format_record(record)

        current_length = sum(len(line) + 1 for line in lines)
        if current_length + len(formatted) > MAX_REPORT_CHARS:
            lines.append(
                "(The report was shortened to fit the Knower context.)"
            )
            break

        lines.append(formatted)
        added += 1

    if len(selected_records) > added:
        lines.append(
            f"Showing {added} of {len(selected_records)} matching candidates."
        )

    print("\n".join(lines))


def main():
    parser = argparse.ArgumentParser(
        description="Indexes and searches structured data in IFC files."
    )
    subparsers = parser.add_subparsers(
        dest="command",
        required=True
    )

    build_parser = subparsers.add_parser("build")
    build_parser.add_argument("--ifc", required=True)
    build_parser.add_argument("--output", required=True)

    query_parser = subparsers.add_parser("query")
    query_parser.add_argument("--index", required=True)
    query_parser.add_argument("--categories", required=True)
    query_parser.add_argument("--question", required=True)

    args = parser.parse_args()

    try:
        if args.command == "build":
            build_index(args.ifc, args.output)
        elif args.command == "query":
            query_index(
                args.index,
                args.categories,
                args.question
            )
    except Exception as error:
        print(f"IFC extractor error: {error}", file=sys.stderr)
        raise SystemExit(1)


if __name__ == "__main__":
    main()