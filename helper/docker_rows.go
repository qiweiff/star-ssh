package main

import (
	"encoding/json"
	"fmt"
	"io"
	"strconv"
	"strings"
)

func nonEmptyLines(value string) []string {
	lines := []string{}
	for _, line := range strings.Split(value, "\n") {
		if strings.TrimSpace(line) != "" {
			lines = append(lines, strings.TrimSpace(line))
		}
	}
	return lines
}

func parseJSONRows(output string, target *[]map[string]any) error {
	*target = []map[string]any{}
	s := output
	for {
		start := indexJSONStart(s)
		if start < 0 {
			return nil
		}
		s = s[start:]
		dec := json.NewDecoder(strings.NewReader(s))
		if s[0] == '[' {
			var rows []map[string]any
			if err := dec.Decode(&rows); err != nil {
				if err == io.EOF {
					return nil
				}
				s = s[1:]
				continue
			}
			*target = append(*target, rows...)
			offset := int(dec.InputOffset())
			if offset <= 0 || offset >= len(s) {
				return nil
			}
			s = s[offset:]
			continue
		}
		var row map[string]any
		if err := dec.Decode(&row); err != nil {
			if err == io.EOF {
				return nil
			}
			s = s[1:]
			continue
		}
		*target = append(*target, row)
		offset := int(dec.InputOffset())
		if offset <= 0 || offset >= len(s) {
			return nil
		}
		s = s[offset:]
	}
}

func indexJSONStart(s string) int {
	for i := 0; i < len(s); i++ {
		if s[i] == '{' || s[i] == '[' {
			return i
		}
	}
	return -1
}

func stringValue(row map[string]any, key string) string {
	if row == nil {
		return ""
	}
	value, ok := row[key]
	if !ok || value == nil {
		return ""
	}
	switch typed := value.(type) {
	case string:
		return typed
	case fmt.Stringer:
		return typed.String()
	default:
		return fmt.Sprint(typed)
	}
}

func intValue(row map[string]any, key string) int {
	value := row[key]
	switch typed := value.(type) {
	case float64:
		return int(typed)
	case int:
		return int(typed)
	case string:
		parsed, _ := strconv.Atoi(typed)
		return parsed
	default:
		return 0
	}
}

func mapValue(row map[string]any, key string) map[string]any {
	value, _ := row[key].(map[string]any)
	return value
}

func stringSlice(value any) []string {
	if value == nil {
		return nil
	}
	items, ok := value.([]any)
	if !ok {
		if text, ok := value.(string); ok && text != "" {
			return []string{text}
		}
		return nil
	}
	result := []string{}
	for _, item := range items {
		if text := fmt.Sprint(item); text != "" && text != "<nil>" {
			result = append(result, text)
		}
	}
	return result
}

func dockerFirstNonEmpty(values ...string) string {
	for _, value := range values {
		if strings.TrimSpace(value) != "" {
			return value
		}
	}
	return ""
}

// Docker list commands emit one object per line, sometimes mixed with CLI notices.
func dockerObjectLines(output string) []map[string]any {
	var rows []map[string]any
	for _, line := range nonEmptyLines(output) {
		var row map[string]any
		if strings.HasPrefix(strings.TrimSpace(line), "{") && json.Unmarshal([]byte(line), &row) == nil {
			rows = append(rows, row)
		}
	}
	return rows
}

func nonNilSlice[T any](values []T) []T {
	if values == nil {
		return []T{}
	}
	return values
}
