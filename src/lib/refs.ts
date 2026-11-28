import { useQuery } from '@tanstack/react-query';
import { supabase } from './supabase';

/** Reference lists many screens need: areas, posts, document and leave types. Cached for a minute. */
export function useAreas() {
  return useQuery({
    queryKey: ['areas'],
    queryFn: async () => {
      const { data, error } = await supabase.from('areas').select('id,name,region,office_address,is_active,wage_region_id').order('name');
      if (error) throw error;
      return data;
    },
    staleTime: 60_000,
  });
}

/** Wage regions with each wage order (daily minimum wage from a date), newest first. */
export function useWageRegions() {
  return useQuery({
    queryKey: ['wage-regions'],
    queryFn: async () => {
      const [regions, wages] = await Promise.all([
        supabase.from('wage_regions').select('id,name,sort_order').order('sort_order').order('name'),
        supabase.from('regional_wages').select('id,wage_region_id,effective_from,daily_wage,wage_order').order('effective_from', { ascending: false }),
      ]);
      if (regions.error) throw regions.error;
      if (wages.error) throw wages.error;
      const list = (wages.data ?? []) as { id: string; wage_region_id: string; effective_from: string; daily_wage: number; wage_order: string | null }[];
      return (regions.data as { id: string; name: string; sort_order: number }[]).map((r) => ({ ...r, wages: list.filter((w) => w.wage_region_id === r.id) }));
    },
    staleTime: 60_000,
  });
}

export function useSites() {
  return useQuery({
    queryKey: ['sites-list'],
    queryFn: async () => {
      const { data, error } = await supabase.from('sites').select('id,name,code,city,area_id,client_id,pay_rule_id,duty_hours,first_shift_start,is_active').order('name');
      if (error) throw error;
      return data;
    },
    staleTime: 60_000,
  });
}

export function useDocTypes() {
  return useQuery({
    queryKey: ['document-types'],
    queryFn: async () => {
      const { data, error } = await supabase.from('document_types').select('*').order('sort_order');
      if (error) throw error;
      return data as {
        id: string; code: string; name: string; category: string; has_expiry: boolean; required_for_deployment: boolean;
        remind_days_before: number; visible_to_employee: boolean; employee_can_upload: boolean; sort_order: number; is_active: boolean;
        storage_folder: '201-file' | 'work-requirements' | 'lesp'; ai_check: boolean;
      }[];
    },
    staleTime: 60_000,
  });
}

export function useLeaveTypes() {
  return useQuery({
    queryKey: ['leave-types'],
    queryFn: async () => {
      const { data, error } = await supabase.from('leave_types').select('*').order('sort_order');
      if (error) throw error;
      return data as {
        id: string; code: string; name: string; description: string | null; days_per_year: number | null; max_days_per_request: number | null;
        is_paid: boolean; requires_attachment: boolean; applies_to_sex: string | null; min_service_months: number; is_active: boolean; sort_order: number;
      }[];
    },
    staleTime: 60_000,
  });
}

/** PostgREST "or" filters break on commas and brackets: keep search text to safe characters. */
export const safeSearch = (v: string) => v.replace(/[^\p{L}\p{N}\s.'-]/gu, ' ').trim();
