// テストはメソッドごとに並べて流す (TUnit の頃からの既定)。同じ静的な状態に触るテストは [DoNotParallelize] で外す
[assembly: Parallelize(Scope = ExecutionScope.MethodLevel)]
