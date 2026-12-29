create or replace function public.is_sensitive_fact(body text) returns boolean
language sql immutable set search_path='' as $$
 select (case when body ~ '【[^】]+】|project[.][^. ]+[.]' then regexp_replace(body, '健康管理(软件|应用|系统|平台)|收入(分类|筛选|图表|统计功能)|支出红/收入绿|记录个人收入与支出', '', 'g') else body end) ~* '(健康|病史|就医|确诊|血压|血糖|焦虑症|糖尿病|心理咨询|医保|手术费|薪水|月薪|欠款|房贷|还款|理财|股票|恋人|恋情|对象是|妻子|丈夫|分手|结婚|婚恋|选举|政治倾向|民主党|共和党|medical|therapy|depression|anxiety|diabet|mortgage|bank account|girlfriend|boyfriend|married|spouse|election|democrat|republican|疾病|治疗|诊断|抑郁|焦虑|药物|服药|过敏|怀孕|手术|财务|资产|负债|收入|薪资|工资|年薪|存款|投资|贷款|感情|恋爱|伴侣|婚姻|离婚|配偶|男友|女友|政治|党派|政党|投票|health|diagnos|medication|allerg|salary|income|debt|financ|romantic|relationship|partner|politic|vot(e|ing))'
$$;
